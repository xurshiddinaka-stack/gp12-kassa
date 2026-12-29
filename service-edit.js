// Corrections only change accounting records, not fiscal receipts or bank transactions.
const editDialog = document.querySelector('#editDialog');
const editForm = document.querySelector('#editForm');
const editStatus = document.querySelector('#editStatus');
const editDifference = document.querySelector('#editDifference');
let editTarget = null;
let editBusy = false;
const customEdit = 'Другая специальность / услуга';
function historyText(row) {
  return (row.history || []).map(change => {
    const delta = change.delta;
    const adjustment = delta > 0 ? 'Доплата '+money.format(delta/100)+' ₸' :
      delta < 0 ? 'Возврат '+money.format(-delta/100)+' ₸' : 'Без доплаты';
    return change.day+' · '+change.actor+' · '+change.fromSpecialty+' → '+change.toSpecialty+
      ' · '+money.format(change.fromAmount/100)+' → '+money.format(change.toAmount/100)+' ₸ · '+adjustment;
  }).join('\n');
}
function updateLocalFromCloud(item, row) {
  if ((row.revision || 0) <= (item.revision || 0)) return false;
  if (item.doctor !== row.specialty) {
    item.originalService ??= item.service;
    item.doctor = row.specialty;
    item.service = row.specialty;
    item.customSpecialty = SPECIALTIES.includes(row.specialty) ? undefined : row.specialty;
  }
  item.amount = row.amount;
  item.revision = row.revision;
  item.history = row.history;
  return true;
}
function editButton(row, online) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.textContent = 'Редактировать';
  button.style.marginRight = '0.4rem';
  button.onclick = async () => {
    if (editBusy || editDialog.open) return;
    button.disabled = true;
    try {
      await syncJob;
      let current = row;
      if (!online) {
        let local = readRecords().find(item => item.id === row.id && !item.archived);
        if (!local) throw new Error('Запись недоступна.');
        if (!local.cloudSent) {
          await syncOnline(true);
          local = readRecords().find(item => item.id === row.id && !item.archived);
        }
        if (!local?.cloudSent || !local.cloudId) throw new Error('Сначала отправьте запись в онлайн-отчёт.');
        const result = await cloud('records',{id:local.cloudId,day:local.sourceDay || local.day,
          initials:initialsOf(local.fio),specialty:specialtyOf(local),amount:local.amount,method:local.method});
        if (result.archived || !result.record) throw new Error('Запись недоступна в онлайн-отчёте.');
        current = {...result.record,sourceDay:local.sourceDay || local.day};
      }
      editTarget = current;
      editForm.reset();
      const choices = editForm.elements.specialty;
      choices.replaceChildren(...[...SPECIALTIES.filter(s => !customCategories.has(s)),customEdit].map(s => new Option(s,s)));
      const previous = current.specialty || 'Не указано';
      choices.value = [...choices.options].some(o=>o.value===previous) ? previous : customEdit;
      editForm.elements.custom.value = choices.value === customEdit ? previous : '';
      editForm.elements.amount.value = (current.amount/100).toFixed(2);
      document.querySelector('#editOld').textContent = 'Текущая услуга: '+previous+' · Оплачено: '+money.format(current.amount/100)+' ₸';
      editStatus.textContent = '';
      updateEdit();
      editDialog.showModal();
    } catch(error) { (online ? cloudStatus : reportStatus).textContent = error.message; }
    finally { button.disabled = false; }
  };
  return button;
}
function updateEdit() {
  const custom = editForm.elements.specialty.value === customEdit;
  document.querySelector('#editCustomLabel').hidden = !custom;
  editForm.elements.custom.disabled = !custom;
  editForm.elements.custom.required = custom;
  if (!editTarget) return;
  const field = editForm.elements.amount;
  if (!field.value || !field.validity.valid) { editDifference.textContent='Введите новую стоимость.'; return; }
  const delta = Math.round(Number(field.value)*100)-editTarget.amount;
  editDifference.textContent = delta > 0 ? 'К доплате: '+money.format(delta/100)+' ₸' :
    delta < 0 ? 'К возврату: '+money.format(-delta/100)+' ₸' : 'Без доплаты и возврата';
}
editForm.addEventListener('input', event => {
  if (event.target.name !== 'confirmed') editForm.elements.confirmed.checked = false;
  updateEdit();
});
document.querySelector('#editCancel').onclick = () => { if (!editBusy) editDialog.close(); };
editDialog.addEventListener('cancel', event => { if (editBusy) event.preventDefault(); });
editForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (editBusy || !editTarget) return;
  const values = Object.fromEntries(new FormData(editForm));
  const specialty = values.specialty === customEdit ? normalizeSpecialty(values.custom) : values.specialty;
  const amount = Math.round(Number(values.amount)*100);
  if (!specialty || !Number.isSafeInteger(amount) || amount<1 || !values.confirmed) {
    editStatus.textContent='Проверьте услугу, сумму и подтверждение.'; return;
  }
  editBusy=true;
  const submit=editForm.querySelector('[type=submit]');
  submit.disabled=true;
  try {
    const row=editTarget;
    await syncJob;
    const result=await cloud('edit-service',{id:row.id,day:row.sourceDay || row.day,
      revision:row.revision || 0,specialty,amount,actor:values.actor,confirmed:true});
    const local=readRecords();
    const item=local.find(r=>r.cloudId===row.id);
    if (item && updateLocalFromCloud(item,result.record)) {
      localStorage.setItem(storageKey,JSON.stringify(local));
      preview.hidden=true;
    }
    editDialog.close();
    showReport();
    syncStatus.hidden=false;
    syncStatus.textContent='Изменение сохранено. '+editDifference.textContent+'. История доступна в отчёте.';
    await renderCloud();
  } catch(error) { editStatus.textContent=error.message; }
  finally { editBusy=false; submit.disabled=false; }
});

function renderAdjustments(adjustments) {
  const body=document.querySelector('#adjustmentRows');
  body.replaceChildren();
  let plus=0,minus=0;
  for (const a of adjustments) {
    const tr=body.insertRow();
    const add=Math.max(a.delta,0), refund=Math.max(-a.delta,0);
    if (!a.archived) { plus+=add; minus+=refund; }
    for(const value of [a.day,a.sourceDay,a.fromSpecialty+' → '+a.toSpecialty+(a.archived?' (архив)':''),money.format(add/100),money.format(refund/100),a.actor]) tr.insertCell().textContent=value;
  }
  document.querySelector('#adjustmentSummary').textContent='Доплаты: '+money.format(plus/100)+' ₸ · Возвраты: '+money.format(minus/100)+' ₸ (без архивных записей)';
}
function adjustmentsExcel(adjustments) {
  const headers=['Дата изменения','Дата исходной оплаты','Услуга до','Услуга после','Доплата, ₸','Возврат, ₸','Кто изменил','Статус записи'];
  const lines=[headers,...adjustments.map(a=>[a.day,a.sourceDay,a.fromSpecialty,a.toSpecialty,Math.max(a.delta,0)/100,Math.max(-a.delta,0)/100,a.actor,a.archived?'Архив':'Активная'])];
  const active=adjustments.filter(a=>!a.archived);
  lines.push(['Итого (без архива)','','','',active.reduce((s,a)=>s+Math.max(a.delta,0),0)/100,active.reduce((s,a)=>s+Math.max(-a.delta,0),0)/100]);
  const xml=lines.map((line,i)=>'<row r="'+(i+1)+'">'+line.map((value,j)=>{
    const ref=String.fromCharCode(65+j)+(i+1);
    return typeof value==='number'?'<c r="'+ref+'" s="2"><v>'+value+'</v></c>':'<c r="'+ref+'" s="'+(i===0?'1':'0')+'" t="inlineStr"><is><t xml:space="preserve">'+escape(value)+'</t></is></c>';
  }).join('')+'</row>').join('');
  const entries={...EXCEL};
  entries['xl/worksheets/sheet1.xml']=entries['xl/worksheets/sheet1.xml']
    .replace(/<cols>.*?<\/cols>/s,'<cols>'+[20,22,32,32,19,19,19,20].map((w,i)=>'<col width="'+w+'" customWidth="1" min="'+(i+1)+'" max="'+(i+1)+'"/>').join('')+'</cols>')
    .replace(/<dimension ref="[^"]+"\/>/,'<dimension ref="A1:H'+lines.length+'"/>')
    .replace(/<autoFilter ref="[^"]+"\/>/,'<autoFilter ref="A1:H'+(adjustments.length+1)+'"/>')
    .replace(/<sheetData>.*?<\/sheetData>/s,()=>'<sheetData>'+xml+'</sheetData>');
  return archive(entries);
}
document.querySelector('#adjustmentExcel').onclick=async()=>{
  try {
    const {start,end,adjustments=[]}=await readCloud();
    const url=URL.createObjectURL(adjustmentsExcel(adjustments));
    const link=document.createElement('a');link.href=url;
    link.download='GP12_Changes_'+start+'_'+end+'.xlsx';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),5000);
  } catch(error){reportError(error);}
};
