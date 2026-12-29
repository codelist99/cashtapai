(()=>{
  const byId=id=>document.getElementById(id),form=byId('paymentForm'),button=byId('checkoutButton'),errorBox=byId('paymentError'),query=new URLSearchParams(location.search),wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const agreementVersion='cashtap-payment-authorization-v1-2026-12-29',agreementStorageKey='cashtap_payment_authorization_v1',agreementDialog=byId('paymentAgreementDialog'),agreementLink=byId('paymentAgreementLink');
  let processing=false,config,checkout,ready=false,authorizationAcceptedAt=localStorage.getItem(agreementStorageKey)||'';
  const buttonText='COMPLETE SECURE ORDER — $17.00',fail=message=>{processing=false;errorBox.textContent=message;button.disabled=false;button.textContent=buttonText};
  const customer=()=>({first_name:byId('firstName').value.trim(),last_name:byId('lastName').value.trim(),email:byId('email').value.trim(),phone:byId('phone').value.trim(),address:byId('address').value.trim(),city:byId('city').value.trim(),state:byId('state').value.trim(),zip:byId('zip').value.trim()});
  const normalizePhone=value=>{const digits=String(value||'').replace(/\D/g,'');return digits.length===10?`+1${digits}`:digits.startsWith('1')&&digits.length===11?`+${digits}`:String(value||'').trim()};
  async function ensureField(setter,getter,value,label){
    for(let attempt=0;attempt<4;attempt++){
      await setter.call(checkout,value);await wait(150);
      const stored=await getter.call(checkout).catch(()=>null);
      if(String(stored||'').trim().toLowerCase()===String(value).trim().toLowerCase())return;
    }
    throw Error(`Your ${label} did not reach the secure payment form. Please try again.`);
  }
  async function complete(transactionId){
    if(!transactionId)throw Error('Payment was approved, but the confirmation number was missing. Please contact support.');
    localStorage.setItem('cashtap_pending_commas_transaction',String(transactionId));
    for(let attempt=0;attempt<12;attempt++){
      try{
        const response=await fetch('/api/checkout/commas-complete',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({transactionId,payment_authorization_accepted:Boolean(authorizationAcceptedAt),payment_authorization_version:agreementVersion,payment_authorization_accepted_at:authorizationAcceptedAt||null,...customer()})}),data=await response.json();
        if(response.ok){localStorage.removeItem('cashtap_pending_commas_transaction');localStorage.removeItem(agreementStorageKey);location.href=query.toString()?`${data.next}?${query}`:data.next;return}
        if(response.status<500&&![404,409,429].includes(response.status))throw Error(data.error||'Payment confirmation failed');
        if(attempt===11)throw Error(data.error||'Your payment was approved, but the next page could not load. Refresh this page to continue without another charge.');
      }catch(error){if(attempt===11)throw error}
      await wait(Math.min(1000+attempt*500,5000));
    }
  }
  function loadSdk(){return new Promise((resolve,reject)=>{if(window.PaymentCheckout)return resolve();const script=document.createElement('script');script.src='https://cdn.embedded.fanbasis.io/embed/index.js';script.onload=resolve;script.onerror=()=>reject(Error('Secure payment fields could not load. Refresh and try again.'));document.head.appendChild(script)})}
  async function mount(){
    await loadSdk();
    const cardName=byId('cardName'),legacyLabels=[cardName.closest('label'),byId('cardNumber').closest('label'),byId('expMonth').closest('.three')];legacyLabels.forEach(element=>{element.hidden=true;element.style.display='none'});legacyLabels.forEach(element=>element.querySelectorAll('input').forEach(input=>input.disabled=true));
    const container=document.createElement('div');container.id='commasCheckout';container.style.cssText='width:100%;min-height:300px;margin:0 0 8px';cardName.closest('label').before(container);
    byId('paymentAgreementLink').textContent='I authorize this $17 one-time charge and the secure storage of my payment method with Commas for optional one-click upgrades that I voluntarily select and authorize on subsequent pages.';
    document.querySelector('.fine').textContent='Your card details are tokenized directly by Commas and are never stored on this website.';
    checkout=PaymentCheckout.create({creatorId:config.creatorId,productId:config.productId,checkoutSessionSecret:config.checkoutSessionSecret,environment:'production',showSubmitButton:false,collectPhone:false,containerOptions:{width:'100%',height:'300px'},theme:{theme:'light',accent_color:'#16a34a',show_product_info:false,show_coupon_row:false,product_layout:'right',fields:{email:{hide:true},first_name:{hide:true},last_name:{hide:true},phone:{hide:true},address:{hide:true}}}});
    checkout.attachToElement(container);checkout.on('checkout:success',async data=>{try{await complete(data?.transactionId||data?.transaction_id)}catch(error){fail(error.message)}});checkout.on('checkout:error',event=>fail(event?.message||event?.data?.errorMessage||'Checkout could not load.'));checkout.on('form:submission_error',event=>fail(event?.data?.errorMessage||event?.errorMessage||event?.message||'Payment could not be completed.'));checkout.on('form:validation',event=>{const errors=event?.errors||event?.data?.errors;if(event?.valid===false||event?.isValid===false||errors?.length)fail(errors?.[0]?.message||'Complete your card information and try again.')});
    await checkout.init();ready=true;button.disabled=false;button.textContent=buttonText;
  }
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(processing||!config)return;if(!form.reportValidity())return;if(!ready||!checkout?.isFormReady())return fail('The secure payment form is still loading. Please wait a moment.');
    authorizationAcceptedAt=new Date().toISOString();localStorage.setItem(agreementStorageKey,authorizationAcceptedAt);
    processing=true;errorBox.textContent='';button.disabled=true;button.textContent='SECURELY PROCESSING…';const details=customer();window.FDIDCaptureEmail?.(details.email);
    try{
      await ensureField(checkout.setFirstName,checkout.getFirstName,details.first_name,'first name');
      await ensureField(checkout.setLastName,checkout.getLastName,details.last_name,'last name');
      await ensureField(checkout.setEmail,checkout.getEmail,details.email,'email');
      await ensureField(checkout.setPhone,checkout.getPhone,normalizePhone(details.phone),'phone number');
      await checkout.setAddress({country:'US',line1:details.address,city:details.city,state:details.state,postal_code:details.zip});await wait(250);
      checkout.submitForm({paymentMethod:'card',forceValidation:true});
    }catch(error){fail(error.message||'Payment could not be completed.')}
  });
  agreementLink.addEventListener('click',()=>agreementDialog.showModal());
  byId('paymentAgreementClose').addEventListener('click',()=>agreementDialog.close());
  byId('paymentAgreementDone').addEventListener('click',()=>agreementDialog.close());
  agreementDialog.addEventListener('click',event=>{const box=agreementDialog.getBoundingClientRect();if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)agreementDialog.close()});
  agreementDialog.addEventListener('close',()=>agreementLink.focus());
  fetch('/api/checkout/config').then(async response=>{const data=await response.json();if(!response.ok)throw Error(data.error||'Checkout unavailable');return data}).then(data=>{config=data;return mount()}).then(async()=>{const pending=localStorage.getItem('cashtap_pending_commas_transaction');if(pending){processing=true;button.disabled=true;button.textContent='RESTORING YOUR APPROVED ORDER…';await complete(pending)}}).catch(error=>fail(error.message));
})();
