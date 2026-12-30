import http from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { refundTransaction, getNmiReturnTransactions } from './lib/nmi.mjs';
import { chargeOpaque, chargeProfile, refundOrVoid } from './lib/authorize-net.mjs';
import { upsertLead, addEvent, one, many, run } from './lib/database.mjs';
import { getMxChargebacks } from './lib/mx-merchant.mjs';
import { processDueMessages } from './lib/automation.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const owner = 'e9cd97bc-7bc8-4a23-bb2f-224a56a84d6b';
const secret = process.env.SESSION_SECRET || process.env.AUTHORIZE_NET_TRANSACTION_KEY || process.env.NMI_PRIVATE_KEY || 'configure-session-secret';
const commasBase='https://www.fanbasis.com/public-api',commasCreator=process.env.COMMAS_CREATOR_ID||'impact-edge-llc',commasFrontProduct=process.env.COMMAS_FRONT_PRODUCT_ID||'84xY3',commasMerchantAccount=`commas:${commasCreator}`,currentMerchant=commasMerchantAccount.replaceAll("'","''");
async function commasRequest(route,{method='GET',body:payload,idempotencyKey}={}){
  const attempts=method==='GET'&&route.startsWith('/transactions/')?12:1;let lastError;
  for(let attempt=0;attempt<attempts;attempt++){
    const response=await fetch(`${commasBase}${route}`,{method,headers:{'x-api-key':process.env.COMMAS_API_KEY||'',...(payload?{'content-type':'application/json'}:{}),...(idempotencyKey?{'idempotency-key':idempotencyKey}:{})},body:payload?JSON.stringify(payload):undefined}),result=await response.json().catch(()=>({}));
    if(response.ok)return result.data;
    lastError=Object.assign(Error(result.message||`Commas request failed (${response.status})`),{status:response.status,details:result});
    if(![404,409,429].includes(response.status)&&response.status<500)throw lastError;
    if(attempt<attempts-1)await new Promise(resolve=>setTimeout(resolve,Math.min(1000+attempt*500,5000)));
  }
  throw lastError;
}
async function commasProfile(email){
  for(let attempt=0;attempt<4;attempt++){
    const found=await commasRequest(`/customers?search=${encodeURIComponent(email)}&per_page=20`),customers=found.customers||found.data||[],customer=customers.find(item=>String(item.email||'').toLowerCase()===String(email).toLowerCase());
    if(customer){const methods=await commasRequest(`/customers/${encodeURIComponent(customer.id)}/payment-methods`),paymentMethods=methods.payment_methods||[],payment=paymentMethods.find(item=>item.is_default)||paymentMethods[0];if(payment)return{customerId:String(customer.id),paymentMethodId:String(payment.id||payment.payment_method_uuid)}}
    if(attempt<3)await new Promise(resolve=>setTimeout(resolve,1500));
  }
  throw Error('Your saved payment method is not ready yet. Please wait a moment and try again.');
}
async function commasCharge({customerId,paymentMethodId,product,orderId}){
  const data=await commasRequest(`/customers/${encodeURIComponent(customerId)}/charge`,{method:'POST',idempotencyKey:`cashtap-${orderId}-${product.name}`,body:{payment_method_id:paymentMethodId,amount_cents:Math.round(product.amount*100),description:product.name,metadata:{offer:'cashtap-ai',order_id:String(orderId)}}});
  if(data.status&&data.status!=='succeeded')throw Error('Payment was not approved.');
  return{transactionId:String(data.charge_id||data.transaction_id||''),responseCode:data.status||'succeeded'};
}
let commasSaleSyncAt=0,commasSaleSyncPromise;
async function syncCommasFrontSales(){
  if(!process.env.COMMAS_API_KEY)return{imported:0,matched:0};
  if(Date.now()-commasSaleSyncAt<30000)return{imported:0,matched:0};
  if(commasSaleSyncPromise)return commasSaleSyncPromise;
  commasSaleSyncPromise=(async()=>{
    const result=await commasRequest('/checkout-sessions/transactions?per_page=100'),transactions=result.transactions||result.data?.transactions||[],accepted=new Set([String(commasFrontProduct),'kqjxv','J32ZK']),product=products.front;let imported=0,matched=0;
    for(const transaction of transactions){
      const transactionId=String(transaction.id||transaction.public_transaction_id||'').trim(),publicId=String(transaction.public_transaction_id||'').trim(),transactionProduct=String(transaction.product?.id||'').trim(),amount=Number(transaction.amount);
      if(!transactionId||!accepted.has(transactionProduct)||Math.abs(amount-product.amount)>.001)continue;
      const existing=await one('SELECT id FROM orders WHERE transaction_id=$1 OR ($2<>\'\' AND transaction_id=$2) LIMIT 1',[transactionId,publicId]);
      if(existing){await run("UPDATE orders SET gateway='commas',merchant_account=$1 WHERE id=$2",[commasMerchantAccount,existing.id]);matched++;continue}
      const buyer=transaction.fan||transaction.buyer||{},email=clean(buyer.email).toLowerCase();if(!email)continue;
      const names=clean(buyer.name).split(/\s+/),firstName=names.shift()||'',lastName=names.join(' '),stamp=transaction.transaction_date||new Date().toISOString(),{lead}=await upsertLead({email,first_name:firstName,last_name:lastName,phone:clean(buyer.phone),source:'commas_sync',landing_page:'/checkout'});
      await run(`INSERT INTO orders(lead_id,product_id,product_name,amount,status,gateway,merchant_account,transaction_id,response_code,response_message,created_at,updated_at) VALUES($1,'front',$2,$3,'paid','commas',$4,$5,'succeeded','Approved',$6,$6) ON CONFLICT(lead_id,product_id) DO UPDATE SET product_name=excluded.product_name,amount=excluded.amount,status='paid',gateway='commas',merchant_account=excluded.merchant_account,transaction_id=excluded.transaction_id,response_code='succeeded',response_message='Approved',updated_at=excluded.updated_at`,[lead.id,product.name,product.amount,commasMerchantAccount,transactionId,stamp]);
      await addEvent(lead.id,'sale',{value:product.amount,product_id:'front',transaction_id:transactionId,metadata:{gateway:'commas',merchant_account:commasMerchantAccount,synchronized:true}});imported++;
    }
    commasSaleSyncAt=Date.now();return{imported,matched};
  })().catch(error=>{console.error('Commas sale synchronization failed',error.message);return{imported:0,matched:0,error:error.message}}).finally(()=>{commasSaleSyncPromise=null});
  return commasSaleSyncPromise;
}
async function commasRefund({transactionId,amount,idempotencyKey}){const data=await commasRequest(`/checkout-sessions/transactions/${encodeURIComponent(transactionId)}/refund`,{method:'POST',idempotencyKey,body:{amount_cents:Math.round(amount*100),reason:'Customer requested refund'}});return{transactionId:String(data.refund_id||transactionId),action:'refund'}}
let refundSyncAt=0,refundSyncPromise,refundSyncStatus={ok:null,message:'Not checked'};
let mxSyncAt=0,mxSyncPromise,mxSyncStatus={ok:null,message:'Not checked'};
async function syncNmiRefunds(){
  if(Date.now()-refundSyncAt<300000)return;
  if(refundSyncPromise)return refundSyncPromise;
  refundSyncPromise=(async()=>{
    let imported=0;
    const [state,first]=await Promise.all([one(`SELECT * FROM sync_state WHERE sync_key='nmi_refunds'`),one(`SELECT MIN(created_at) first_at FROM orders WHERE status='paid'`)]);
    if(!first?.first_at){refundSyncAt=Date.now();refundSyncStatus={ok:true,message:'No paid orders to reconcile',checkedAt:new Date().toISOString()};return}
    const start=state?.last_success_at?new Date(new Date(state.last_success_at).getTime()-3*86400000):new Date(new Date(first.first_at).getTime()-86400000),returns=await getNmiReturnTransactions(start,new Date()),[orders,stored]=await Promise.all([many(`SELECT * FROM orders WHERE status='paid' AND gateway='nmi' AND transaction_id IS NOT NULL`),many(`SELECT gateway_transaction_id FROM refunds WHERE gateway_transaction_id IS NOT NULL`)]),orderByTransaction=new Map(orders.map(order=>[String(order.transaction_id),order])),storedIds=new Set(stored.map(item=>String(item.gateway_transaction_id)));
    for(const refund of returns){
      if(storedIds.has(refund.transactionId))continue;
      const order=orderByTransaction.get(refund.originalTransactionId);if(!order||!refund.amount)continue;
      const inserted=(await run(`INSERT INTO refunds(order_id,lead_id,action,amount,status,original_transaction_id,gateway_transaction_id,response_message,created_at,updated_at) VALUES($1,$2,$3,$4,'succeeded',$5,$6,'Synchronized from NMI',$7,$7) ON CONFLICT(gateway_transaction_id) DO NOTHING RETURNING id`,[order.id,order.lead_id,refund.action,refund.amount,order.transaction_id,refund.transactionId,refund.submittedAt]))[0];if(!inserted)continue;
      await run(`UPDATE orders SET refunded_amount=LEAST(amount,refunded_amount+$1),refund_status=CASE WHEN refunded_amount+$1>=amount THEN 'refunded' ELSE 'partially_refunded' END,refund_updated_at=$2 WHERE id=$3`,[refund.amount,refund.submittedAt,order.id]);
      await addEvent(order.lead_id,'refund',{value:refund.amount,product_id:order.product_id,transaction_id:refund.transactionId,metadata:{gateway:'nmi',action:refund.action,synchronized:true,original_transaction_id:order.transaction_id}});imported++;
    }
    const checkedAt=new Date().toISOString(),message=`NMI history synchronized; ${imported} new returns imported`;
    await run(`INSERT INTO sync_state(sync_key,last_success_at,status,details,updated_at) VALUES('nmi_refunds',$1,'ok',$2,$1) ON CONFLICT(sync_key) DO UPDATE SET last_success_at=excluded.last_success_at,status=excluded.status,details=excluded.details,updated_at=excluded.updated_at`,[checkedAt,message]);refundSyncAt=Date.now();refundSyncStatus={ok:true,message,checkedAt};
  })().catch(error=>{refundSyncStatus={ok:false,message:error.message,checkedAt:new Date().toISOString()};console.error('NMI refund sync failed',error.message)}).finally(()=>{refundSyncPromise=null});
  return refundSyncPromise;
}
async function syncMxChargebacks(){
  if(Date.now()-mxSyncAt<300000)return;
  if(mxSyncPromise)return mxSyncPromise;
  mxSyncPromise=(async()=>{
    const mx=await getMxChargebacks({force:true});
    if(!mx.connected)throw new Error(mx.error||'MX Merchant chargeback API is unavailable');
    let imported=0,updated=0;
    for(const record of mx.records||[]){
      if(!record.processor_case_id||!Number(record.amount||0))continue;
      const existing=await one('SELECT id FROM chargebacks WHERE processor_case_id=$1',[record.processor_case_id]);
      await run(`INSERT INTO chargebacks(order_id,lead_id,amount,status,processor_case_id,transaction_id,reason,occurred_at,processor_type,attention,fraud,updated_at)
        VALUES(NULL,NULL,$1,$2,$3,$4,$5,$6,$7,FALSE,FALSE,NOW())
        ON CONFLICT(processor_case_id) DO UPDATE SET amount=excluded.amount,status=excluded.status,transaction_id=excluded.transaction_id,reason=excluded.reason,occurred_at=excluded.occurred_at,processor_type=excluded.processor_type,updated_at=excluded.updated_at`,
        [Number(record.amount||0),record.status||'open',record.processor_case_id,record.transaction_id||'',record.reason||'MX Merchant chargeback',record.occurred_at,record.processor_type||'mx_merchant']);
      existing?updated++:imported++;
    }
    const checkedAt=new Date().toISOString(),message=`MX Merchant synchronized: ${mx.count} chargebacks totaling $${Number(mx.total||0).toFixed(2)}; ${imported} imported, ${updated} updated`;
    await run(`INSERT INTO sync_state(sync_key,last_success_at,status,details,updated_at) VALUES('mx_chargebacks',$1,'ok',$2,$1) ON CONFLICT(sync_key) DO UPDATE SET last_success_at=excluded.last_success_at,status=excluded.status,details=excluded.details,updated_at=excluded.updated_at`,[checkedAt,message]);
    mxSyncAt=Date.now();mxSyncStatus={ok:true,message,checkedAt};
  })().catch(async error=>{mxSyncStatus={ok:false,message:error.message,checkedAt:new Date().toISOString()};try{await run(`INSERT INTO sync_state(sync_key,status,details,updated_at) VALUES('mx_chargebacks','error',$1,NOW()) ON CONFLICT(sync_key) DO UPDATE SET status=excluded.status,details=excluded.details,updated_at=excluded.updated_at`,[error.message])}catch{}console.error('MX Merchant chargeback sync failed',error.message)}).finally(()=>{mxSyncPromise=null});
  return mxSyncPromise;
}
const products = Object.freeze({
  front: { name:'CashTap AI', amount:17, next:'/oto1-e' },
  oto1: { name:'CashTap AI DFY', amount:197, next:'/oto2-e' },
  oto1_discount: { name:'CashTap AI DFY - Special Offer', amount:97, next:'/oto2-e' },
  oto2: { name:'Automated Profits', amount:99, next:'/oto3-e' },
  oto2_discount: { name:'Automated Profits - Special Offer', amount:47, next:'/oto3-e' },
  oto3: { name:'Instant Income', amount:67, next:'/oto4-e' },
  oto3_discount: { name:'Instant Income - Special Offer', amount:37, next:'/oto4-e' },
  oto4: { name:'Cyber Protection', amount:127, next:'/oto5-e' },
  oto4_discount: { name:'Cyber Protection - Special Offer', amount:79, next:'/oto5-e' },
  oto5: { name:'Autopilot Earnings', amount:147, next:'/oto6-e' },
  oto5_discount: { name:'Autopilot Earnings - Special Offer', amount:47, next:'/oto6-e' },
  oto6: { name:'High-Ticket Payout', amount:89, next:'/oto7-e' },
  oto6_discount: { name:'High-Ticket Payout - Special Offer', amount:47, next:'/oto7-e' },
  oto7: { name:'Full Turnkey Reseller & License Rights Edition', amount:167, next:'/thankyou-e' },
  oto7_discount: { name:'Full Turnkey Reseller & License Rights Edition - Special Offer', amount:67, next:'/thankyou-e' }
});

const paymentAuthorizationVersion='cashtap-payment-authorization-v1-2026-12-29';
const paymentAuthorizationText=[
  'Payment Authorization & Fraudulent Chargeback Agreement',
  '',
  'By checking this box and completing my purchase, I acknowledge and agree to the following:',
  '',
  'Payment Authorization: I authorize this $17 one-time charge and the secure storage of my payment method with Commas for optional one-click upgrades that I voluntarily select and authorize on subsequent pages.',
  '',
  'Transaction Verification: I acknowledge that transaction information, including my IP address, device information, payment authentication records, checkout acceptance, and purchase history, may be recorded and retained for transaction verification, security, and fraud prevention.',
  '',
  "Refunds and Customer Support: I understand that I may contact customer support directly for assistance, billing concerns, or refund requests in accordance with the company's refund policy.",
  '',
  'Fraudulent Chargebacks: I understand that knowingly submitting a false or fraudulent payment dispute, misrepresenting an authorized transaction as unauthorized, or intentionally seeking duplicate reimbursement constitutes prohibited conduct.',
  '',
  'Legal Action and Financial Liability: In the event of an intentionally fraudulent dispute, the company reserves the right to contest the chargeback, submit supporting evidence to financial institutions, refer the matter to legal counsel, and pursue all available legal remedies. Where legally permitted and enforceable, the company may seek recovery of up to $500 in reasonable administrative and investigative expenses, as well as additional actual damages, chargeback fees, collection expenses, court costs, and reasonable attorney fees.',
  '',
  'Acknowledgment: By checking this box, I confirm that I am authorized to use the payment method provided, that I am voluntarily completing this purchase, and that I have read, understood, and accepted these terms. Nothing in this agreement limits my lawful consumer protection or legitimate payment dispute rights.'
].join('\n');
const paymentAuthorizationSha256=crypto.createHash('sha256').update(paymentAuthorizationText).digest('hex');

const clean = value => String(value ?? '').trim();
const clientIp = req => clean(req.headers['x-forwarded-for']).split(',')[0] || clean(req.headers['x-real-ip']);
const json = (res, status, payload) => { res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}); res.end(JSON.stringify(payload)); };
const body = async req => { let raw=''; for await (const chunk of req) { raw+=chunk; if(raw.length>1e6) throw Error('Payload too large'); } return raw ? JSON.parse(raw) : {}; };
const sign = value => crypto.createHmac('sha256', secret).update(value).digest('base64url');
const encode = data => { const value=Buffer.from(JSON.stringify(data)).toString('base64url'); return `${value}.${sign(value)}`; };
const decode = req => {
  const raw=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('cta_session='))?.slice(12);
  if(!raw) return null;
  const split=raw.lastIndexOf('.'); if(split<1) return null;
  const value=raw.slice(0,split), supplied=raw.slice(split+1), expected=sign(value);
  if(supplied.length!==expected.length || !crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected))) return null;
  try { const data=JSON.parse(Buffer.from(value,'base64url').toString()); return Date.now()-data.createdAt<86400000 ? data : null; } catch { return null; }
};
const setSession = (res,data) => res.setHeader('set-cookie',`cta_session=${encode(data)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400`);
const invoice = product => `CTA-${product}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
const secureEqual=(a,b)=>{const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&crypto.timingSafeEqual(x,y)};
const adminToken=()=>crypto.createHmac('sha256',secret).update('cashtap-admin').digest('base64url');
const adminOk=req=>{const c=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('cta_admin='));return Boolean(c)&&secureEqual(decodeURIComponent(c.slice(10)),adminToken())};
const setAdmin=res=>res.setHeader('set-cookie',`cta_admin=${encodeURIComponent(adminToken())}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800`);
const memberSign=value=>crypto.createHmac('sha256',secret).update(`cashtap-member:${value}`).digest('base64url');
const makeMemberSession=(memberId,activityId)=>{const value=Buffer.from(JSON.stringify({memberId:Number(memberId),activityId:Number(activityId),created:Date.now()})).toString('base64url');return `${value}.${memberSign(value)}`};
const readMemberSession=req=>{try{const cookie=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith('cta_member='));if(!cookie)return null;const token=decodeURIComponent(cookie.slice(11)),dot=token.lastIndexOf('.'),value=token.slice(0,dot),signature=token.slice(dot+1);if(dot<1||!secureEqual(signature,memberSign(value)))return null;const data=JSON.parse(Buffer.from(value,'base64url').toString());return Date.now()-data.created<30*86400000?data:null}catch{return null}};
const setMemberSession=(res,memberId,activityId)=>res.setHeader('set-cookie',`cta_member=${encodeURIComponent(makeMemberSession(memberId,activityId))}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`);
const clearMemberSession=res=>res.setHeader('set-cookie','cta_member=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
const startMemberActivity=async memberId=>(await one('INSERT INTO cashtap_member_sessions(member_id) VALUES($1) RETURNING id',[memberId])).id;
const touchMemberActivity=async session=>{if(!session?.activityId)return;await run(`UPDATE cashtap_member_sessions SET duration_seconds=duration_seconds+LEAST(90,GREATEST(0,EXTRACT(EPOCH FROM (NOW()-last_activity_at)))::int),last_activity_at=NOW() WHERE id=$1 AND member_id=$2 AND ended_at IS NULL`,[session.activityId,session.memberId])};
const endMemberActivity=async session=>{if(!session?.activityId)return;await run(`UPDATE cashtap_member_sessions SET duration_seconds=duration_seconds+LEAST(90,GREATEST(0,EXTRACT(EPOCH FROM (NOW()-last_activity_at)))::int),last_activity_at=NOW(),ended_at=NOW() WHERE id=$1 AND member_id=$2 AND ended_at IS NULL`,[session.activityId,session.memberId])};
const memberPasswordHash=password=>{const salt=crypto.randomBytes(16).toString('hex'),hash=crypto.scryptSync(String(password),salt,64).toString('hex');return `${salt}:${hash}`};
const memberPasswordOk=(password,stored)=>{try{const [salt,expected]=String(stored).split(':'),actual=crypto.scryptSync(String(password),salt,64);return expected.length===actual.length*2&&crypto.timingSafeEqual(actual,Buffer.from(expected,'hex'))}catch{return false}};
const memberForRequest=async req=>{const session=readMemberSession(req);return session?one(`SELECT m.*,l.first_name,l.last_name FROM cashtap_member_accounts m JOIN leads l ON l.id=m.lead_id WHERE m.id=$1`,[session.memberId]):null};
const csvCell=v=>`"${String(v??'').replace(/"/g,'""')}"`;
const range=url=>{const end=new Date(url.searchParams.get('end')||Date.now()),start=new Date(url.searchParams.get('start')||end-86400000);return{start:start.toISOString(),end:end.toISOString()}};

async function api(req,res,url) {
  if(['GET','POST'].includes(req.method)&&url.pathname==='/api/unsubscribe'){const email=String(url.searchParams.get('email')||'').trim().toLowerCase(),token=String(url.searchParams.get('token')||''),expected=email?crypto.createHmac('sha256',process.env.SESSION_SECRET||process.env.CRON_SECRET).update(email).digest('base64url'):'';if(!email||!secureEqual(token,expected))return json(res,400,{error:'Invalid unsubscribe link'});await run('UPDATE leads SET unsubscribed=TRUE,email_consent=FALSE,updated_at=$1 WHERE LOWER(email)=$2',[new Date().toISOString(),email]);if(req.method==='POST')return json(res,200,{ok:true});res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});return res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>Unsubscribed</title><main style="max-width:560px;margin:12vh auto;padding:30px;font:18px Arial;text-align:center"><h1>You are unsubscribed</h1><p>You will no longer receive marketing emails from this offer.</p></main>')}
  if(req.method==='GET'&&url.pathname==='/api/cron/email'){const supplied=req.headers.authorization||'',expected=`Bearer ${process.env.CRON_SECRET||''}`;if(!process.env.CRON_SECRET||!secureEqual(supplied,expected))return json(res,401,{error:'Unauthorized'});return json(res,200,{ok:true,processed:await processDueMessages()})}
  if(req.method==='POST'&&url.pathname==='/api/member/setup'){
    const input=await body(req),email=clean(input.email).toLowerCase(),password=String(input.password||''),checkoutSession=decode(req);if(!/^\S+@\S+\.\S+$/.test(email))return json(res,400,{error:'Enter the email used for your purchase'});if(password.length<8)return json(res,400,{error:'Password must be at least 8 characters'});
    const lead=checkoutSession?await one(`SELECT l.* FROM leads l WHERE LOWER(l.email)=LOWER($1) AND LOWER(l.email)=LOWER($2) AND EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=l.id AND o.status='paid')`,[checkoutSession.email,email]):await one(`SELECT l.* FROM leads l WHERE LOWER(l.email)=LOWER($1) AND EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=l.id AND o.status='paid') LIMIT 1`,[email]);if(!lead)return json(res,403,{error:'We could not verify a completed CashTap purchase'});if(await one('SELECT id FROM cashtap_member_accounts WHERE lead_id=$1 OR email=$2',[lead.id,email]))return json(res,409,{error:'Your CashTap member account already exists. Sign in instead.'});
    const member=await one(`INSERT INTO cashtap_member_accounts(lead_id,email,password_hash,last_login_at) VALUES($1,$2,$3,NOW()) RETURNING id`,[lead.id,email,memberPasswordHash(password)]),activityId=await startMemberActivity(member.id);setMemberSession(res,member.id,activityId);return json(res,201,{ok:true,next:'/dashboard'});
  }
  if(req.method==='POST'&&url.pathname==='/api/member/login'){
    const input=await body(req),email=clean(input.email).toLowerCase(),member=await one('SELECT * FROM cashtap_member_accounts WHERE email=$1',[email]);if(!member||!memberPasswordOk(input.password,member.password_hash))return json(res,401,{error:'Incorrect email or password'});const activityId=await startMemberActivity(member.id);await run('UPDATE cashtap_member_accounts SET last_login_at=NOW(),updated_at=NOW() WHERE id=$1',[member.id]);setMemberSession(res,member.id,activityId);return json(res,200,{ok:true,next:'/dashboard'});
  }
  if(req.method==='POST'&&url.pathname==='/api/member/logout'){await endMemberActivity(readMemberSession(req));clearMemberSession(res);return json(res,200,{ok:true})}
  if(req.method==='POST'&&url.pathname==='/api/member/activity'){const session=readMemberSession(req);if(!session)return json(res,401,{error:'CashTap member sign-in required'});await touchMemberActivity(session);return json(res,200,{ok:true})}
  if(url.pathname.startsWith('/api/member/')){
    const member=await memberForRequest(req);if(!member)return json(res,401,{error:'CashTap member sign-in required'});
    if(req.method==='GET'&&url.pathname==='/api/member/me'){const orders=await many(`SELECT product_id FROM orders WHERE lead_id=$1 AND status='paid'`,[member.lead_id]);return json(res,200,{member:{id:Number(member.id),email:member.email,firstName:member.first_name,lastName:member.last_name,isAdmin:Boolean(member.is_admin),createdAt:member.created_at},products:orders.map(x=>x.product_id)})}
    if(req.method==='GET'&&url.pathname==='/api/member/links')return json(res,200,{items:await many('SELECT * FROM cashtap_member_links WHERE member_id=$1 ORDER BY updated_at DESC',[member.id])});
    if(req.method==='POST'&&url.pathname==='/api/member/links'){const input=await body(req),name=clean(input.name).slice(0,120),link=clean(input.url).slice(0,1000),niche=clean(input.niche).slice(0,100);try{const parsed=new URL(link);if(!['http:','https:'].includes(parsed.protocol))throw Error()}catch{return json(res,400,{error:'Enter a valid URL'})}if(!name)return json(res,400,{error:'Enter a link name'});return json(res,201,{ok:true,item:await one(`INSERT INTO cashtap_member_links(member_id,name,url,niche) VALUES($1,$2,$3,$4) RETURNING *`,[member.id,name,link,niche])})}
    const linkMatch=url.pathname.match(/^\/api\/member\/links\/(\d+)$/);if(linkMatch&&req.method==='DELETE'){const item=await one('DELETE FROM cashtap_member_links WHERE id=$1 AND member_id=$2 RETURNING id',[Number(linkMatch[1]),member.id]);return item?json(res,200,{ok:true}):json(res,404,{error:'Link not found'})}
    if(req.method==='GET'&&url.pathname==='/api/member/content'){const type=clean(url.searchParams.get('type')).slice(0,60);return json(res,200,{items:await many(`SELECT * FROM cashtap_member_content WHERE member_id=$1 AND ($2='' OR content_type=$2) ORDER BY updated_at DESC`,[member.id,type])})}
    if(req.method==='POST'&&url.pathname==='/api/member/content'){const input=await body(req),type=clean(input.type).slice(0,60),title=clean(input.title).slice(0,160),allowed=new Set(['campaign','post_set','dfy_kit','email_set','saved_template']);if(!allowed.has(type)||!title)return json(res,400,{error:'Invalid saved content'});const item=await one(`INSERT INTO cashtap_member_content(member_id,content_type,title,niche,source_url,payload) VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`,[member.id,type,title,clean(input.niche).slice(0,100),clean(input.sourceUrl).slice(0,1000),JSON.stringify(input.payload||{})]);return json(res,201,{ok:true,item})}
    const contentMatch=url.pathname.match(/^\/api\/member\/content\/(\d+)$/);if(contentMatch&&req.method==='DELETE'){const item=await one('DELETE FROM cashtap_member_content WHERE id=$1 AND member_id=$2 RETURNING id',[Number(contentMatch[1]),member.id]);return item?json(res,200,{ok:true}):json(res,404,{error:'Saved item not found'})}
    if(req.method==='POST'&&url.pathname==='/api/member/request'){const input=await body(req),requestType=clean(input.type),message=clean(input.message).slice(0,5000);if(!['support','license'].includes(requestType)||!message)return json(res,400,{error:'Enter a valid request'});return json(res,201,{ok:true,item:await one(`INSERT INTO cashtap_member_requests(member_id,request_type,email,message) VALUES($1,$2,$3,$4) RETURNING id,status,created_at`,[member.id,requestType,member.email,message])})}
  }
  if(req.method==='POST'&&url.pathname==='/api/admin/login'){const input=await body(req);if(!secureEqual(input.pin,'67'))return json(res,401,{error:'Incorrect PIN'});setAdmin(res);return json(res,200,{ok:true})}
  if(url.pathname.startsWith('/api/admin/')){
    if(!adminOk(req))return json(res,401,{error:'Admin PIN required'});
    if(req.method==='GET')await syncCommasFrontSales();
    if(req.method==='POST'&&url.pathname==='/api/admin/email-consent-backfill'){const updated=await run(`UPDATE leads SET email_consent=TRUE,updated_at=NOW() WHERE email IS NOT NULL AND email<>'' AND unsubscribed=FALSE AND email_consent=FALSE RETURNING id`);const totals=await one(`SELECT COUNT(*) FILTER(WHERE email IS NOT NULL AND email<>'' AND email_consent=TRUE AND unsubscribed=FALSE)::int eligible,COUNT(*) FILTER(WHERE unsubscribed=TRUE)::int suppressed FROM leads`);return json(res,200,{ok:true,updated:updated.length,...totals})}
    if(req.method==='GET'&&url.pathname==='/api/admin/email-center'){const audiences=await one(`SELECT COUNT(*) FILTER(WHERE email IS NOT NULL AND email<>'' AND email_consent=TRUE AND unsubscribed=FALSE)::int all,COUNT(*) FILTER(WHERE email IS NOT NULL AND email<>'' AND email_consent=TRUE AND unsubscribed=FALSE AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=leads.id AND o.status='paid'))::int leads,COUNT(*) FILTER(WHERE email IS NOT NULL AND email<>'' AND email_consent=TRUE AND unsubscribed=FALSE AND EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=leads.id AND o.status='paid'))::int buyers FROM leads`),stats=await one(`SELECT COUNT(*) FILTER(WHERE channel='email' AND status='scheduled')::int scheduled,COUNT(*) FILTER(WHERE channel='email' AND status='sent')::int sent,COUNT(*) FILTER(WHERE channel='email' AND status='failed')::int failed FROM messages`);return json(res,200,{configured:Boolean(process.env.RESEND_API_KEY&&process.env.EMAIL_FROM),audiences,stats})}
    if(req.method==='POST'&&url.pathname==='/api/admin/email-send'){const input=await body(req),audience=String(input.audience||'individual'),subject=String(input.subject||'').trim().slice(0,200),message=String(input.message||'').trim().slice(0,20000);if(!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)return json(res,409,{error:'Email provider is not configured'});if(!subject||!message)return json(res,400,{error:'Subject and message are required'});let extra='',params=[subject,message];if(audience==='individual'){const email=String(input.email||'').trim().toLowerCase();if(!email)return json(res,400,{error:'Recipient email is required'});extra='AND LOWER(email)=$3';params.push(email)}else if(audience==='leads')extra="AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=leads.id AND o.status='paid')";else if(audience==='buyers')extra="AND EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=leads.id AND o.status='paid')";else if(audience!=='all')return json(res,400,{error:'Invalid audience'});const rows=await run(`INSERT INTO messages(lead_id,channel,recipient,subject,body,status,scheduled_at,created_at) SELECT id,'email',email,$1,$2,'scheduled',NOW(),NOW() FROM leads WHERE email IS NOT NULL AND email<>'' AND email_consent=TRUE AND unsubscribed=FALSE ${extra} RETURNING id`,params);if(!rows.length)return json(res,409,{error:'No consented, subscribed recipients match this selection'});await processDueMessages();return json(res,201,{ok:true,queued:rows.length})}
    const r=range(url),q=clean(url.searchParams.get('q')).slice(0,100),page=Math.max(1,Number(url.searchParams.get('page'))||1),limit=50,offset=(page-1)*limit;
    if(req.method==='POST'&&url.pathname==='/api/admin/member-admin'){const input=await body(req),email=clean(input.email).toLowerCase(),password=String(input.password||'');if(!/^\S+@\S+\.\S+$/.test(email)||password.length<8)return json(res,400,{error:'Valid email and an 8-character password are required'});const result=await upsertLead({email,first_name:'Support',last_name:'Admin',source:'cashtap_member_admin'}),member=await one(`INSERT INTO cashtap_member_accounts(lead_id,email,password_hash,is_admin) VALUES($1,$2,$3,TRUE) ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash,is_admin=TRUE,updated_at=NOW() RETURNING id,email,is_admin`,[result.lead.id,email,memberPasswordHash(password)]);return json(res,200,{ok:true,member})}
    if(req.method==='GET'&&url.pathname==='/api/admin/report'){
      const [periodApprovals,storedChargebacks,mxState]=await Promise.all([one(`SELECT COUNT(*) approvals FROM orders WHERE status='paid' AND gateway='commas' AND merchant_account='${currentMerchant}' AND updated_at >= $1 AND updated_at < $2`,[r.start,r.end]),many(`SELECT c.* FROM chargebacks c JOIN orders o ON o.id=c.order_id WHERE c.status NOT IN ('won','reversed') AND o.gateway='commas' AND o.merchant_account='${currentMerchant}' AND c.occurred_at >= $1 AND c.occurred_at < $2`,[r.start,r.end]),one(`SELECT status,last_success_at,updated_at FROM sync_state WHERE sync_key='mx_chargebacks'`)]);
      const [e,l,o,refundTotals,spendStats,routes,devices,payments,offers,attribution,trend]=await Promise.all([
        one(`SELECT COUNT(*) FILTER(WHERE type='page_view') views,COUNT(DISTINCT metadata->>'session_id') FILTER(WHERE type='page_view') visitors,COUNT(DISTINCT metadata->>'session_id') FILTER(WHERE type='page_view' AND page='/checkout') checkout_visitors,COUNT(DISTINCT metadata->>'session_id') FILTER(WHERE type='page_view' AND page='/thankyou-e') thankyou_visitors,COUNT(*) FILTER(WHERE type='step2_webinar_click') step2_webinar_clicks,COUNT(DISTINCT metadata->>'session_id') FILTER(WHERE type='step2_webinar_click') step2_webinar_clickers,COUNT(*) FILTER(WHERE type='checkout_start') checkout_started,COUNT(*) FILTER(WHERE type='video_unmute') video_engaged,COUNT(*) FILTER(WHERE type='video_25') video_25,COUNT(*) FILTER(WHERE type='video_50') video_50,COUNT(*) FILTER(WHERE type='video_75') video_75,COUNT(*) FILTER(WHERE type='video_100') video_100 FROM events WHERE created_at BETWEEN $1 AND $2`,[r.start,r.end]),one('SELECT COUNT(*) leads FROM leads WHERE created_at BETWEEN $1 AND $2',[r.start,r.end]),one(`SELECT COUNT(*) attempts,COUNT(*) FILTER(WHERE status='paid') approvals,COUNT(*) FILTER(WHERE status='declined') declines,COUNT(*) FILTER(WHERE status='error') errors,COUNT(DISTINCT lead_id) payment_people,COUNT(DISTINCT lead_id) FILTER(WHERE status='paid') buyers,COUNT(DISTINCT lead_id) FILTER(WHERE status='declined') declined_people,COALESCE(SUM(amount) FILTER(WHERE status='paid'),0) revenue FROM orders WHERE gateway='commas' AND merchant_account='${currentMerchant}' AND updated_at BETWEEN $1 AND $2`,[r.start,r.end]),one(`SELECT COALESCE(SUM(r.amount),0) refunds FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.status='succeeded' AND o.gateway='commas' AND o.merchant_account='${currentMerchant}' AND r.created_at >= $1 AND r.created_at < $2`,[r.start,r.end]),
        one(`SELECT COALESCE(SUM(amount),0) traffic_spend,COALESCE(SUM(clicks),0) ad_clicks,COALESCE(SUM(impressions),0) ad_impressions FROM traffic_spend WHERE spend_date >= ($1::timestamptz AT TIME ZONE 'America/Chicago')::date AND spend_date < CASE WHEN ($2::timestamptz AT TIME ZONE 'America/Chicago')::time=time '00:00' THEN ($2::timestamptz AT TIME ZONE 'America/Chicago')::date ELSE ($2::timestamptz AT TIME ZONE 'America/Chicago')::date+1 END`,[r.start,r.end]),many(`SELECT page path,COUNT(DISTINCT metadata->>'session_id')::int visitors,COUNT(*)::int views FROM events WHERE type='page_view' AND created_at BETWEEN $1 AND $2 GROUP BY page ORDER BY views DESC`,[r.start,r.end]),many(`SELECT COALESCE(metadata->>'device','Unknown') device,COUNT(DISTINCT metadata->>'session_id')::int visitors FROM events WHERE type='page_view' AND created_at BETWEEN $1 AND $2 GROUP BY 1`,[r.start,r.end]),many(`SELECT COALESCE(response_code,'—') response_code,COALESCE(response_message,'No gateway message') response,status,COUNT(*)::int attempts,COUNT(DISTINCT lead_id)::int people,COALESCE(SUM(amount),0) amount FROM orders WHERE gateway='commas' AND merchant_account='${currentMerchant}' AND updated_at BETWEEN $1 AND $2 GROUP BY 1,2,3 ORDER BY attempts DESC`,[r.start,r.end]),many(`SELECT product_id offer_key,product_name,COUNT(DISTINCT lead_id)::int people,COUNT(*)::int attempts,COUNT(*) FILTER(WHERE status='paid')::int approvals,COUNT(*) FILTER(WHERE status='declined')::int declines,COALESCE(SUM(amount) FILTER(WHERE status='paid'),0) revenue FROM orders WHERE gateway='commas' AND merchant_account='${currentMerchant}' AND updated_at BETWEEN $1 AND $2 GROUP BY 1,2`,[r.start,r.end]),many(`SELECT COALESCE(NULLIF(l.utm_source,''),l.source,'direct') source,COALESCE(NULLIF(l.utm_campaign,''),'—') campaign,COUNT(*)::int leads,COUNT(*) FILTER(WHERE EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=l.id AND o.status='paid' AND o.gateway='commas' AND o.merchant_account='${currentMerchant}'))::int buyers FROM leads l WHERE l.created_at BETWEEN $1 AND $2 GROUP BY 1,2`,[r.start,r.end]),many(`SELECT date_trunc('hour',created_at) bucket,COUNT(*) FILTER(WHERE type='page_view')::int views,0::int leads,0::numeric revenue FROM events WHERE created_at BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`,[r.start,r.end])]);
      const n=v=>Number(v||0),chargebacks=storedChargebacks.reduce((sum,item)=>sum+n(item.amount),0),s={...Object.fromEntries(Object.entries(e||{}).map(([k,v])=>[k,n(v)])),leads:n(l?.leads),...Object.fromEntries(Object.entries(o||{}).map(([k,v])=>[k,n(v)])),refunds:n(refundTotals?.refunds),chargebacks,chargebacks_count:storedChargebacks.length,chargeback_approvals:n(periodApprovals?.approvals),chargeback_connected:mxState?.status==='ok',chargeback_stale:mxState?.status==='error',...Object.fromEntries(Object.entries(spendStats||{}).map(([k,v])=>[k,n(v)]))};s.net_revenue=s.revenue-s.refunds-s.chargebacks;s.chargeback_rate=s.chargeback_approvals?+(s.chargebacks_count/s.chargeback_approvals*100).toFixed(2):0;s.approval_rate=s.attempts?+(s.approvals/s.attempts*100).toFixed(1):0;s.conversion=s.visitors?+(s.buyers/s.visitors*100).toFixed(2):0;s.lead_conversion=s.leads?+(s.buyers/s.leads*100).toFixed(2):0;s.aov=s.buyers?s.revenue/s.buyers:0;s.rpv=s.visitors?s.revenue/s.visitors:0;s.rpl=s.leads?s.revenue/s.leads:0;return json(res,200,{range:r,summary:s,routes,devices,payments,offers,attribution,trend});
    }
    if(req.method==='POST'&&url.pathname==='/api/admin/sync-financials'){
      await Promise.all([syncNmiRefunds(),syncMxChargebacks()]);
      return json(res,200,{ok:true,refundSyncStatus,mxSyncStatus});
    }
    if(req.method==='GET'&&url.pathname==='/api/admin/system-audit'){
      const identity=await one(`SELECT current_database() database,current_user db_user`),orderProducts=await many(`SELECT product_id,product_name,MIN(amount) min_amount,MAX(amount) max_amount,COUNT(*)::int records FROM orders GROUP BY 1,2 ORDER BY 1,2`),databaseFingerprint=crypto.createHash('sha256').update(process.env.DATABASE_URL||'missing').digest('hex').slice(0,16);
      return json(res,200,{offer:'cashtap-ai',gateway:'commas',legacyGateway:'authorize_net',database:{...identity,fingerprint:databaseFingerprint},catalog:products,orderProducts});
    }
    if(req.method==='GET'&&url.pathname==='/api/admin/orders'){const params=[r.start,r.end,q],where=`o.gateway='commas' AND o.merchant_account='${currentMerchant}' AND o.updated_at BETWEEN $1 AND $2 AND ($3='' OR CONCAT_WS(' ',l.first_name,l.last_name) ILIKE '%'||$3||'%' OR l.email ILIKE '%'||$3||'%' OR l.phone ILIKE '%'||$3||'%')`,total=Number((await one(`SELECT COUNT(*) total FROM orders o JOIN leads l ON l.id=o.lead_id WHERE ${where}`,params)).total),items=await many(`SELECT o.*,l.first_name,l.last_name,l.email,l.phone FROM orders o JOIN leads l ON l.id=o.lead_id WHERE ${where} ORDER BY o.updated_at DESC LIMIT $4 OFFSET $5`,[...params,limit,offset]);return json(res,200,{items,pagination:{page,pageSize:limit,total,pages:Math.max(1,Math.ceil(total/limit))},range:r})}
    const sold=`SELECT l.id,l.first_name,l.last_name,l.email,l.phone,COUNT(o.id)::int purchase_count,COUNT(o.id) FILTER(WHERE o.transaction_id IS NOT NULL AND o.amount>o.refunded_amount)::int refundable_count,COALESCE(SUM(GREATEST(0,o.amount-o.refunded_amount)) FILTER(WHERE o.transaction_id IS NOT NULL),0) refundable_amount,COALESCE(SUM(o.amount),0) gross_sales,STRING_AGG(o.product_name,', ' ORDER BY o.created_at) products,MIN(o.created_at) first_purchase_at,MAX(o.updated_at) last_purchase_at,COUNT(o.id) FILTER(WHERE o.refunded_amount>0)::int refund_count,COALESCE(SUM(o.refunded_amount),0) refund_amount,COALESCE(SUM(o.amount-o.refunded_amount),0) net_sales FROM leads l JOIN orders o ON o.lead_id=l.id AND o.status='paid' AND o.gateway='commas' AND o.merchant_account='${currentMerchant}' GROUP BY l.id`;
    if(req.method==='GET'&&url.pathname==='/api/admin/leads'){const total=Number((await one(`SELECT COUNT(*) total FROM leads WHERE $1='' OR CONCAT_WS(' ',first_name,last_name) ILIKE '%'||$1||'%' OR email ILIKE '%'||$1||'%' OR phone ILIKE '%'||$1||'%'`,[q])).total),items=await many(`SELECT *,status display_status FROM leads WHERE $1='' OR CONCAT_WS(' ',first_name,last_name) ILIKE '%'||$1||'%' OR email ILIKE '%'||$1||'%' OR phone ILIKE '%'||$1||'%' ORDER BY created_at DESC LIMIT $2 OFFSET $3`,[q,limit,offset]);return json(res,200,{items,pagination:{page,pageSize:limit,total,pages:Math.max(1,Math.ceil(total/limit))}})}
    if(req.method==='GET'&&url.pathname==='/api/admin/buyer-orders'){const leadId=Number(url.searchParams.get('leadId'));if(!Number.isSafeInteger(leadId)||leadId<1)return json(res,400,{error:'Invalid buyer'});const items=await many(`SELECT id,product_name,amount,refunded_amount,refund_status,transaction_id,updated_at FROM orders WHERE lead_id=$1 AND status='paid' AND gateway='commas' AND merchant_account=$2 ORDER BY updated_at DESC`,[leadId,commasMerchantAccount]);return json(res,200,{items})}
    if(req.method==='GET'&&url.pathname==='/api/admin/buyer-member-stats'){const leadId=Number(url.searchParams.get('leadId'));if(!Number.isSafeInteger(leadId)||leadId<1)return json(res,400,{error:'Invalid buyer'});const member=await one(`SELECT m.id,m.email,m.created_at,m.last_login_at,COUNT(s.id)::int login_count,COALESCE(SUM(s.duration_seconds),0)::int total_seconds,MAX(s.last_activity_at) last_activity_at,BOOL_OR(s.ended_at IS NULL AND s.last_activity_at>NOW()-INTERVAL '2 minutes') online FROM cashtap_member_accounts m LEFT JOIN cashtap_member_sessions s ON s.member_id=m.id WHERE m.lead_id=$1 GROUP BY m.id`,[leadId]);if(!member)return json(res,200,{created:false});const sessions=await many(`SELECT started_at,last_activity_at,ended_at,duration_seconds FROM cashtap_member_sessions WHERE member_id=$1 ORDER BY started_at DESC LIMIT 20`,[member.id]);return json(res,200,{created:true,member:{email:member.email,createdAt:member.created_at,lastLoginAt:member.last_login_at,loginCount:Number(member.login_count),totalSeconds:Number(member.total_seconds),lastActivityAt:member.last_activity_at,online:Boolean(member.online)},sessions})}
    if(req.method==='GET'&&url.pathname==='/api/admin/sales'){const filter=`($1='' OR CONCAT_WS(' ',s.first_name,s.last_name) ILIKE '%'||$1||'%' OR COALESCE(s.email,'') ILIKE '%'||$1||'%' OR COALESCE(s.phone,'') ILIKE '%'||$1||'%' OR (REGEXP_REPLACE($1,'\\D','','g')<>'' AND REGEXP_REPLACE(COALESCE(s.phone,''),'\\D','','g') LIKE '%'||REGEXP_REPLACE($1,'\\D','','g')||'%'))`,total=Number((await one(`SELECT COUNT(*) total FROM (${sold}) s WHERE ${filter}`,[q])).total),items=await many(`SELECT * FROM (${sold}) s WHERE ${filter} ORDER BY last_purchase_at DESC LIMIT $2 OFFSET $3`,[q,limit,offset]);return json(res,200,{items,pagination:{page,pageSize:limit,total,pages:Math.max(1,Math.ceil(total/limit))}})}
    if(req.method==='GET'&&url.pathname==='/api/admin/dashboard')return json(res,200,{automations:await many('SELECT * FROM automations ORDER BY created_at DESC'),messages:await many('SELECT * FROM messages ORDER BY created_at DESC LIMIT 100')});
    if(req.method==='GET'&&url.pathname==='/api/admin/traffic-spend'){
      const [orders,refundTotal,spend,items,refundItems,chargebackItems]=await Promise.all([
        one(`SELECT COALESCE(SUM(amount),0) gross_revenue FROM orders WHERE status='paid' AND gateway='commas' AND merchant_account='${currentMerchant}' AND updated_at >= $1 AND updated_at < $2`,[r.start,r.end]),
        one(`SELECT COALESCE(SUM(r.amount),0) refunds FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.status='succeeded' AND o.gateway='commas' AND o.merchant_account='${currentMerchant}' AND r.created_at >= $1 AND r.created_at < $2`,[r.start,r.end]),
        one(`SELECT COALESCE(SUM(amount),0) total FROM traffic_spend WHERE spend_date >= ($1::timestamptz AT TIME ZONE 'America/Chicago')::date AND spend_date < CASE WHEN ($2::timestamptz AT TIME ZONE 'America/Chicago')::time=time '00:00' THEN ($2::timestamptz AT TIME ZONE 'America/Chicago')::date ELSE ($2::timestamptz AT TIME ZONE 'America/Chicago')::date+1 END`,[r.start,r.end]),
        many(`SELECT id,spend_date,amount,clicks,impressions,source,notes,created_at FROM traffic_spend WHERE spend_date >= ($1::timestamptz AT TIME ZONE 'America/Chicago')::date AND spend_date < CASE WHEN ($2::timestamptz AT TIME ZONE 'America/Chicago')::time=time '00:00' THEN ($2::timestamptz AT TIME ZONE 'America/Chicago')::date ELSE ($2::timestamptz AT TIME ZONE 'America/Chicago')::date+1 END ORDER BY spend_date DESC,id DESC`,[r.start,r.end]),
        many(`SELECT r.id,r.amount,r.action,r.created_at,l.first_name,l.last_name,l.email,o.product_name FROM refunds r JOIN orders o ON o.id=r.order_id JOIN leads l ON l.id=r.lead_id WHERE r.status='succeeded' AND o.gateway='commas' AND o.merchant_account='${currentMerchant}' AND r.created_at >= $1 AND r.created_at < $2 ORDER BY r.created_at DESC,r.id DESC`,[r.start,r.end]),
        many(`SELECT c.*,l.first_name,l.last_name,l.email,o.product_name FROM chargebacks c JOIN orders o ON o.id=c.order_id LEFT JOIN leads l ON l.id=c.lead_id WHERE c.status NOT IN ('won','reversed') AND o.gateway='commas' AND o.merchant_account='${currentMerchant}' AND c.occurred_at >= $1 AND c.occurred_at < $2 ORDER BY c.occurred_at DESC,c.id DESC`,[r.start,r.end])
      ]);
      const grossRevenue=Number(orders?.gross_revenue||0),refunds=Number(refundTotal?.refunds||0),chargebacks=chargebackItems.reduce((sum,item)=>sum+Number(item.amount||0),0),totalSpend=Number(spend?.total||0);
      return json(res,200,{grossRevenue,refunds,chargebacks,revenue:grossRevenue-refunds,totalSpend,profit:grossRevenue-refunds-chargebacks-totalSpend,items,refundItems,chargebackItems,refundSyncStatus,mxSyncStatus});
    }
    if(req.method==='POST'&&url.pathname==='/api/admin/traffic-spend'){
      const input=await body(req),spendDate=clean(input.spend_date),amount=Math.round(Number(input.amount)*100)/100,clicks=input.clicks===''||input.clicks==null?0:Number(input.clicks),impressions=input.impressions===''||input.impressions==null?0:Number(input.impressions);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(spendDate)||Number.isNaN(Date.parse(`${spendDate}T00:00:00Z`)))return json(res,400,{error:'Choose a valid spend date'});
      if(!Number.isFinite(amount)||amount<=0)return json(res,400,{error:'Enter a traffic spend greater than zero'});
      if(!Number.isSafeInteger(clicks)||clicks<0||!Number.isSafeInteger(impressions)||impressions<0)return json(res,400,{error:'Clicks and impressions must be whole numbers of zero or more'});
      const item=await one(`INSERT INTO traffic_spend(spend_date,amount,clicks,impressions,source,notes) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,spend_date,amount,clicks,impressions,source,notes,created_at`,[spendDate,amount,clicks,impressions,clean(input.source).slice(0,120),clean(input.notes).slice(0,500)]);
      return json(res,201,{ok:true,item});
    }
    const trafficSpendMatch=url.pathname.match(/^\/api\/admin\/traffic-spend\/(\d+)$/);
    if(trafficSpendMatch&&req.method==='PUT'){
      const id=Number(trafficSpendMatch[1]),input=await body(req),spendDate=String(input.spend_date||'').trim(),amount=Math.round(Number(input.amount)*100)/100,clicks=input.clicks===''||input.clicks==null?0:Number(input.clicks),impressions=input.impressions===''||input.impressions==null?0:Number(input.impressions);
      if(!Number.isSafeInteger(id)||id<1)return json(res,400,{error:'Invalid traffic spend entry'});
      if(!/^\d{4}-\d{2}-\d{2}$/.test(spendDate)||Number.isNaN(Date.parse(`${spendDate}T00:00:00Z`)))return json(res,400,{error:'Choose a valid spend date'});
      if(!Number.isFinite(amount)||amount<=0)return json(res,400,{error:'Enter a traffic spend greater than zero'});
      if(!Number.isSafeInteger(clicks)||clicks<0||!Number.isSafeInteger(impressions)||impressions<0)return json(res,400,{error:'Clicks and impressions must be whole numbers of zero or more'});
      const item=await one(`UPDATE traffic_spend SET spend_date=$1,amount=$2,clicks=$3,impressions=$4,source=$5,notes=$6 WHERE id=$7 RETURNING id,spend_date,amount,clicks,impressions,source,notes,created_at`,[spendDate,amount,clicks,impressions,String(input.source||'').trim().slice(0,120),String(input.notes||'').trim().slice(0,500),id]);
      if(!item)return json(res,404,{error:'Traffic spend entry not found'});
      return json(res,200,{ok:true,item});
    }
    if(trafficSpendMatch&&req.method==='DELETE'){
      const id=Number(trafficSpendMatch[1]);if(!Number.isSafeInteger(id)||id<1)return json(res,400,{error:'Invalid traffic spend entry'});
      const item=await one('DELETE FROM traffic_spend WHERE id=$1 RETURNING id',[id]);if(!item)return json(res,404,{error:'Traffic spend entry not found'});
      return json(res,200,{ok:true,id});
    }
    if(req.method==='POST'&&url.pathname==='/api/admin/leads'){const input=await body(req),result=await upsertLead({...input,source:'admin'});await addEvent(result.lead.id,'opt_in',{metadata:{source:'admin'}});return json(res,201,{ok:true,id:Number(result.lead.id)})}
    if(req.method==='POST'&&url.pathname==='/api/admin/automations'){const input=await body(req),trigger=['opt_in','conversion'].includes(input.trigger_event)?input.trigger_event:'opt_in';if(!['email','sms'].includes(input.channel))return json(res,400,{error:'Invalid channel'});await run(`INSERT INTO automations(name,channel,delay_minutes,subject,message,enabled,trigger_event,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,NOW(),NOW())`,[clean(input.name),input.channel,Number(input.delay_minutes)||0,clean(input.subject),clean(input.message),Boolean(input.enabled),trigger]);return json(res,201,{ok:true})}
    if(req.method==='POST'&&url.pathname==='/api/admin/refunds'){
      const input=await body(req);if(!secureEqual(input.pin,'67'))return json(res,401,{error:'Incorrect confirmation PIN'});
      const orderId=Number(input.orderId);if(!Number.isSafeInteger(orderId)||orderId<1)return json(res,400,{error:'Invalid order'});
      const current=await one(`SELECT * FROM orders WHERE id=$1 AND status='paid'`,[orderId]);if(!current?.transaction_id)return json(res,409,{error:'Only approved gateway transactions can be refunded'});
      const remaining=Number(current.amount)-Number(current.refunded_amount||0),requested=input.amount==null||input.amount===''?remaining:Number(input.amount),amount=Math.round(requested*100)/100;if(!Number.isFinite(amount)||amount<=0||amount>remaining)return json(res,400,{error:'Invalid refund amount'});
      const reserved=(await run(`UPDATE orders SET refunded_amount=refunded_amount+$1,refund_status='processing',refund_updated_at=NOW() WHERE id=$2 AND status='paid' AND refund_status<>'processing' AND amount-refunded_amount >= $1 RETURNING *`,[amount,orderId]))[0];if(!reserved)return json(res,409,{error:'Refund exceeds the remaining balance or another refund is processing'});
      let audit;try{audit=(await run(`INSERT INTO refunds(order_id,lead_id,amount,status,original_transaction_id,created_at,updated_at) VALUES($1,$2,$3,'processing',$4,NOW(),NOW()) RETURNING *`,[orderId,reserved.lead_id,amount,reserved.transaction_id]))[0]}catch(error){await run(`UPDATE orders SET refunded_amount=GREATEST(0,refunded_amount-$1),refund_status=CASE WHEN refunded_amount-$1<=0 THEN '' ELSE 'partially_refunded' END,refund_updated_at=NOW() WHERE id=$2`,[amount,orderId]);throw error}
      const gateway=reserved.gateway||'nmi';let result;try{result=gateway==='commas'?await commasRefund({transactionId:reserved.transaction_id,amount,idempotencyKey:`CTA-R-${audit.id}`}):gateway==='authorize_net'?await refundOrVoid({transactionId:reserved.transaction_id,amount,invoice:`CTA-R-${audit.id}`}):await refundTransaction({transactionId:reserved.transaction_id,amount})}catch(error){await run(`UPDATE refunds SET status='failed',response_message=$1,updated_at=NOW() WHERE id=$2`,[String(error.message).slice(0,500),audit.id]);await run(`UPDATE orders SET refunded_amount=GREATEST(0,refunded_amount-$1),refund_status=CASE WHEN refunded_amount-$1<=0 THEN '' ELSE 'partially_refunded' END,refund_updated_at=NOW() WHERE id=$2`,[amount,orderId]);return json(res,409,{error:error.message})}
      const action=result.action||'refund';try{await run(`UPDATE refunds SET action=$1,status='succeeded',gateway_transaction_id=$2,response_message='Refunded successfully',updated_at=NOW() WHERE id=$3`,[action,result.transactionId,audit.id]);await run(`UPDATE orders SET refund_status=CASE WHEN refunded_amount>=amount THEN 'refunded' ELSE 'partially_refunded' END,refund_updated_at=NOW() WHERE id=$1`,[orderId]);await addEvent(reserved.lead_id,'refund',{value:amount,product_id:reserved.product_id,transaction_id:result.transactionId,metadata:{gateway,action,order_id:orderId,original_transaction_id:reserved.transaction_id}})}catch(error){console.error(`${gateway} refund succeeded but dashboard audit failed`,error);return json(res,200,{ok:true,action,amount,transactionId:result.transactionId,warning:'The gateway completed the refund, but dashboard synchronization requires review.'})}
      return json(res,200,{ok:true,action,amount,transactionId:result.transactionId});
    }
    if(req.method==='GET'&&(url.pathname==='/api/admin/leads/export'||url.pathname==='/api/admin/sales/export')){const rows=url.pathname.includes('sales')?await many(sold):await many('SELECT * FROM leads ORDER BY created_at DESC'),keys=rows[0]?Object.keys(rows[0]):[],csv='\uFEFF'+[keys.map(csvCell).join(','),...rows.map(x=>keys.map(k=>csvCell(x[k])).join(','))].join('\r\n');res.writeHead(200,{'content-type':'text/csv','content-disposition':'attachment; filename="cashtap-export.csv"'});return res.end(csv)}
    return json(res,404,{error:'Not found'});
  }
  if(req.method==='GET'&&url.pathname==='/api/fdid/config')return json(res,200,{clientId:String(process.env.FD_CLIENT_ID||'').trim()});
  if(req.method==='GET' && url.pathname==='/api/checkout/config') {
    if(!process.env.COMMAS_API_KEY||!process.env.COMMAS_EMBED_SECRET)return json(res,503,{error:'Secure checkout is not configured'});
    return json(res,200,{gateway:'commas',creatorId:commasCreator,productId:commasFrontProduct,checkoutSessionSecret:process.env.COMMAS_EMBED_SECRET,environment:'production',product:{name:products.front.name,amount:products.front.amount}});
  }
  if(req.method==='GET' && url.pathname.startsWith('/api/player/')) {
    const player=url.pathname.match(/^\/api\/player\/([a-z0-9]+)\.js$/)?.[1];
    if(!player) return json(res,404,{error:'Not found'});
    const remote=`https://scripts.converteai.net/${owner}/players/${player}/v4/player.js`;
    const response=await fetch(remote); if(!response.ok) return json(res,response.status,{error:'Player unavailable'});
    const script=(await response.text()).replaceAll('https://explodely.com/p/464145644','/checkout');
    res.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'public, max-age=300'}); return res.end(script);
  }
  if(req.method==='POST'&&url.pathname==='/api/checkout/commas-complete'){
    try{
      const input=await body(req),transactionId=clean(input.transactionId);if(!transactionId)return json(res,400,{error:'Missing payment confirmation'});
      const transaction=await commasRequest(`/transactions/${encodeURIComponent(transactionId)}`),transactionProduct=String(transaction.product?.id||transaction.service?.id||''),amount=Number(transaction.amount),transactionStatus=clean(transaction.status||transaction.payment_status).toLowerCase(),currency=clean(transaction.currency).toUpperCase()||'USD';
      if(transactionProduct!==commasFrontProduct||Math.abs(amount-products.front.amount)>.001)throw Error('Payment confirmation did not match this offer');
      const buyer=transaction.fan||transaction.customer||{},fullName=clean(buyer.name),parts=fullName.split(/\s+/),firstName=clean(input.first_name)||parts.shift()||'',lastName=clean(input.last_name)||parts.join(' '),customer={first_name:firstName,last_name:lastName,email:clean(buyer.email)||clean(input.email),phone:clean(buyer.phone)||clean(input.phone),address:clean(input.address),city:clean(input.city),state:clean(input.state),zip:clean(input.zip)};
      if(!customer.first_name||!customer.last_name||!customer.email||!customer.phone||!customer.address||!customer.city||!customer.state||!customer.zip)throw Error('Complete all contact and billing fields');
      const {lead}=await upsertLead({...customer,source:'checkout',landing_page:'/checkout',ip:clientIp(req)}),profile=await commasProfile(customer.email),stamp=transaction.transaction_date||new Date().toISOString();
      let order=await one(`SELECT * FROM orders WHERE lead_id=$1 AND product_id='front'`,[lead.id]);
      const alreadyRecorded=order?.status==='paid'&&String(order.transaction_id)===transactionId;
      if(order)await run(`UPDATE orders SET status='paid',gateway='commas',merchant_account=$1,transaction_id=$2,response_code='succeeded',response_message='Approved',updated_at=$3 WHERE id=$4`,[commasMerchantAccount,transactionId,stamp,order.id]);
      else order=(await run(`INSERT INTO orders(lead_id,product_id,product_name,amount,status,gateway,merchant_account,transaction_id,response_code,response_message,created_at,updated_at) VALUES($1,'front',$2,$3,'paid','commas',$4,$5,'succeeded','Approved',$6,$6) RETURNING *`,[lead.id,products.front.name,products.front.amount,commasMerchantAccount,transactionId,stamp]))[0];
      const explicitAuthorization=input.payment_authorization_accepted===true&&clean(input.payment_authorization_version)===paymentAuthorizationVersion;
      const transactionSucceeded=!transactionStatus||['approved','captured','completed','paid','success','successful','succeeded'].includes(transactionStatus);
      if(explicitAuthorization&&transactionSucceeded){
        const suppliedAcceptedAt=clean(input.payment_authorization_accepted_at),clientAcceptedAt=suppliedAcceptedAt&&!Number.isNaN(Date.parse(suppliedAcceptedAt))?new Date(suppliedAcceptedAt).toISOString():null;
        try{
          await run(`INSERT INTO payment_authorization_acceptances(transaction_id,order_id,lead_id,agreement_version,agreement_text,agreement_sha256,client_accepted_at,transaction_at,ip,user_agent,product_id,gateway_product_id,product_name,amount,currency,customer_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'front',$11,$12,$13,$14,$15::jsonb) ON CONFLICT(transaction_id) DO NOTHING`,[transactionId,order.id,lead.id,paymentAuthorizationVersion,paymentAuthorizationText,paymentAuthorizationSha256,clientAcceptedAt,stamp,clientIp(req),clean(req.headers['user-agent']).slice(0,1000),commasFrontProduct,products.front.name,amount,currency,JSON.stringify(customer)]);
        }catch{console.error('Payment authorization audit write failed')}
      }
      if(!alreadyRecorded)await addEvent(lead.id,'sale',{value:products.front.amount,product_id:'front',transaction_id:transactionId,metadata:{gateway:'commas',merchant_account:commasMerchantAccount}});
      await run(`INSERT INTO gateway_profiles(lead_id,gateway,customer_profile_id,payment_profile_id,created_at,updated_at) VALUES($1,'commas',$2,$3,NOW(),NOW()) ON CONFLICT(lead_id) DO UPDATE SET gateway='commas',customer_profile_id=excluded.customer_profile_id,payment_profile_id=excluded.payment_profile_id,updated_at=NOW()`,[lead.id,profile.customerId,profile.paymentMethodId]);
      setSession(res,{...customer,gateway:'commas',customerProfileId:profile.customerId,paymentProfileId:profile.paymentMethodId,purchased:['front'],createdAt:Date.now()});
      return json(res,200,{ok:true,next:products.front.next,transactionId});
    }catch(error){return json(res,error.status===404?404:409,{error:error.message})}
  }
  if(req.method==='POST' && url.pathname==='/api/checkout/authorize-disabled') {
    const input=await body(req);
    if(!input.consent) return json(res,400,{error:'Payment authorization is required'});
    if(!input.opaqueData?.dataDescriptor||!input.opaqueData?.dataValue) return json(res,400,{error:'Secure card token is required'});
    const customer={first_name:clean(input.first_name),last_name:clean(input.last_name),email:clean(input.email),phone:clean(input.phone),address:clean(input.address),city:clean(input.city),state:clean(input.state),zip:clean(input.zip)};
    if(!customer.first_name||!customer.last_name||!customer.email||!customer.phone||!customer.address||!customer.city||!customer.state||!customer.zip) return json(res,400,{error:'Complete all contact and billing fields'});
    const {lead}=await upsertLead({...customer,source:'checkout',landing_page:'/checkout',ip:clientIp(req)});let order=(await run(`INSERT INTO orders(lead_id,product_id,product_name,amount,status,gateway,created_at,updated_at) VALUES($1,'front',$2,$3,'pending','authorize_net',NOW(),NOW()) ON CONFLICT(lead_id,product_id) DO UPDATE SET status='pending',gateway='authorize_net',updated_at=NOW() RETURNING *`,[lead.id,products.front.name,products.front.amount]))[0];
    try {
      const payment=await chargeOpaque({product:products.front,opaqueData:input.opaqueData,customer,invoice:invoice('front')});
      await run(`UPDATE orders SET status='paid',transaction_id=$1,response_code=$2,response_message='Approved',updated_at=NOW() WHERE id=$3`,[payment.transactionId,payment.responseCode,order.id]);if(payment.customerProfileId&&payment.paymentProfileId)await run(`INSERT INTO gateway_profiles(lead_id,gateway,customer_profile_id,payment_profile_id,created_at,updated_at) VALUES($1,'authorize_net',$2,$3,NOW(),NOW()) ON CONFLICT(lead_id) DO UPDATE SET gateway='authorize_net',customer_profile_id=excluded.customer_profile_id,payment_profile_id=excluded.payment_profile_id,updated_at=NOW()`,[lead.id,payment.customerProfileId,payment.paymentProfileId]);await addEvent(lead.id,'sale',{value:products.front.amount,product_id:'front',transaction_id:payment.transactionId,metadata:{gateway:'authorize_net'}});
      setSession(res,{...customer,gateway:'authorize_net',customerProfileId:payment.customerProfileId,paymentProfileId:payment.paymentProfileId,purchased:['front'],createdAt:Date.now()});
      return json(res,200,{ok:true,next:products.front.next,transactionId:payment.transactionId});
    } catch(error) {await run(`UPDATE orders SET status='declined',response_code=$1,response_message=$2,updated_at=NOW() WHERE id=$3`,[error.code||'',error.message,order.id]);return json(res,402,{error:error.message,code:error.code||'declined'}); }
  }
  if(req.method==='POST' && url.pathname==='/api/purchase') {
    const input=await body(req), session=decode(req), product=products[input.product];
    if(!session) return json(res,401,{error:'Your secure checkout session expired. Please complete the initial checkout again.'});
    if(!product || input.product==='front') return json(res,400,{error:'Unknown upgrade'});
    if(session.purchased.includes(input.product)) return json(res,200,{ok:true,next:product.next,alreadyPurchased:true});
    const {lead}=await upsertLead({...session,source:'checkout',ip:clientIp(req)}),profile=await one(`SELECT * FROM gateway_profiles WHERE lead_id=$1 AND gateway='commas'`,[lead.id]);if(!profile)return json(res,409,{error:'Your saved payment method is unavailable. Please contact support.'});let order=(await run(`INSERT INTO orders(lead_id,product_id,product_name,amount,status,gateway,merchant_account,created_at,updated_at) VALUES($1,$2,$3,$4,'pending','commas',$5,NOW(),NOW()) ON CONFLICT(lead_id,product_id) DO UPDATE SET status='pending',gateway='commas',merchant_account=excluded.merchant_account,updated_at=NOW() RETURNING *`,[lead.id,input.product,product.name,product.amount,commasMerchantAccount]))[0];
    try {
      const payment=await commasCharge({product,customerId:profile.customer_profile_id,paymentMethodId:profile.payment_profile_id,orderId:order.id});
      await run(`UPDATE orders SET status='paid',merchant_account=$1,transaction_id=$2,response_code=$3,response_message='Approved',updated_at=NOW() WHERE id=$4`,[commasMerchantAccount,payment.transactionId,payment.responseCode,order.id]);await addEvent(lead.id,'sale',{value:product.amount,product_id:input.product,transaction_id:payment.transactionId,metadata:{gateway:'commas',merchant_account:commasMerchantAccount,one_click:true}});
      setSession(res,{...session,purchased:[...session.purchased,input.product]});
      return json(res,200,{ok:true,next:product.next,transactionId:payment.transactionId});
    } catch(error) {await run(`UPDATE orders SET status='declined',response_code=$1,response_message=$2,updated_at=NOW() WHERE id=$3`,[error.code||'',error.message,order.id]);return json(res,402,{error:error.message,code:error.code||'declined'}); }
  }
  if(req.method==='POST'&&url.pathname==='/api/events'){const input=await body(req);await addEvent(null,clean(input.type)||'event',{page:clean(input.page),metadata:input});return json(res,201,{ok:true})}
  if(req.method==='POST'&&url.pathname==='/api/leads'){const input=await body(req),result=await upsertLead({...input,ip:clientIp(req)});await addEvent(result.lead.id,'opt_in',{page:input.landing_page,metadata:input});return json(res,201,{ok:true,id:Number(result.lead.id)})}
  return json(res,404,{error:'Not found'});
}

const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.svg':'image/svg+xml'};
async function staticFile(req,res,url) {
  let rel=decodeURIComponent(url.pathname);
  if(rel==='/thankyou'||rel==='/thankyou/'){
    res.writeHead(307,{'location':`/thankyou-e${url.search}`,'cache-control':'no-store'});
    return res.end();
  }
  if(rel==='/admin'||rel==='/admin/') rel=adminOk(req)?'/public/admin.html':'/public/admin-login.html';
  if(rel==='/member-login'||rel==='/member-login/') rel='/public/member-login.html';
  else if(['/dashboard','/create','/vault','/links','/training','/support','/upgrades/dfy','/upgrades/automated','/upgrades/instant','/upgrades/cyber','/upgrades/autopilot','/upgrades/high-ticket','/upgrades/license'].includes(rel)) rel='/public/member.html';
  if(rel==='/') rel='/fe-e/index.html';
  else if(rel==='/rich-janitor-story'||rel==='/rich-janitor-story/') rel='/public/rich-janitor-story.html';
  else if(rel==='/checkout'||rel==='/checkout/') rel='/public/checkout.html';
  else if(rel.startsWith('/assets/')) rel='/public/'+rel.slice(8);
  else if(!path.extname(rel)) rel=rel.replace(/\/$/,'')+'/index.html';
  const file=path.resolve(root,'.'+rel);
  if(!file.startsWith(root)) return json(res,403,{error:'Forbidden'});
  try { const info=await stat(file); if(!info.isFile()) throw Error(); if(path.extname(file)==='.html'){let html=await readFile(file,'utf8');if(url.pathname==='/thankyou-e'||url.pathname==='/thankyou-e/'){html=html.replaceAll('https://cal.com/support-staff-wznd51/wificode-onboarding','https://cal.com/wificode-schedule/15min').replaceAll('https://cal.com/support-staff-wznd51/cashtap-ai-onboarding','https://cal.com/wificode-schedule/15min').replaceAll('Thanks for purchasing WifiCode','Thanks for purchasing CashTap AI').replaceAll('(828) 257-1162','(206) 703-2153').replaceAll('+18282571162','+12067032153');const memberStyle='<style>.cta-member-access{position:relative;z-index:99999;padding:38px 18px;text-align:center;background:linear-gradient(135deg,#061b13,#0b7048);border-bottom:8px solid #8cffba;color:#fff}.cta-member-access h2{margin:0 0 18px;font:900 clamp(28px,5vw,52px)/1 Arial,sans-serif}.cta-member-access a{display:block;max-width:760px;margin:auto;padding:22px;border-radius:14px;background:#18c77b;color:#052015!important;text-decoration:none;font:900 clamp(28px,5vw,58px)/1 Arial,sans-serif;box-shadow:0 8px 0 #08794a,0 0 35px #8cffba;animation:cta-pulse .8s infinite alternate}@keyframes cta-pulse{to{transform:scale(1.04);filter:brightness(1.2)}}</style>';const memberSection='<section class="cta-member-access"><h2>Access Your CashTap Dashboard</h2><a href="/member-login">CREATE YOUR ACCOUNT</a></section>';html=html.replace('</head>',memberStyle+'</head>').replace(/<body([^>]*)>/i,'<body$1>'+memberSection)}if(!html.includes('/assets/tracker.js'))html=html.replace(/<\/body>/i,'<script src="/assets/tracker.js" defer></script></body>');res.writeHead(200,{'content-type':types['.html'],'cache-control':'no-store'});return res.end(html)}res.writeHead(200,{'content-type':types[path.extname(file)]||'application/octet-stream','cache-control':'public, max-age=60'}); createReadStream(file).pipe(res); }
  catch { json(res,404,{error:'Not found'}); }
}

export async function handler(req,res) {
  try { let url=new URL(req.url,`http://${req.headers.host||'localhost'}`); const rewritten=url.searchParams.get('__path'); if(rewritten){const original=url;url=new URL('/'+rewritten.replace(/^\//,''),url);for(const [key,value] of original.searchParams)if(key!=='__path')url.searchParams.append(key,value)} if(url.pathname.startsWith('/api/')) await api(req,res,url); else await staticFile(req,res,url); }
  catch(error) { console.error(error); json(res,500,{error:'Server error'}); }
}

export default handler;

if(!process.env.VERCEL) http.createServer(handler).listen(port,()=>console.log(`CashTap AI running at http://localhost:${port}`));
