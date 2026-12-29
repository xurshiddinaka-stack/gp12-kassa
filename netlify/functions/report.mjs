import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';

const METHODS = ['Наличные', 'Карта', 'QR'];
const SPECIALTIES = ["Кардиолог", "Онколог", "Невролог", "Травматолог", "Хирург", "Оториноларинголог (ЛОР)", "Офтальмолог", "Эндокринолог", "Уролог", "Гинеколог", "Дерматолог", "Педиатр", "Терапевт", "Стоматолог", "Справка 075", "Справка 072", "Справка 028", "Другой специалист", "Другая услуга", "Не указано"];
const SESSION_SECONDS = 8 * 3600;
const json = (body, status = 200, headers = {}) => Response.json(body, {
  status, headers: {'Cache-Control':'no-store', ...headers}
});
const error = (message, status) => json({error:message},status);
const hash = value => createHash('sha256').update(value).digest();
const sign = (value, key) => createHmac('sha256',key).update(value).digest('hex');
const cookie = (value,maxAge) => 'gp12_report='+value+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+maxAge;
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value;
}
function session(request,key) {
  const value = request.headers.get('Cookie')?.match(/(?:^|;\s*)gp12_report=(\d{1,12}\.[a-f0-9]{64})(?:;|$)/)?.[1];
  if (!value) return false;
  const [expires,signature] = value.split('.');
  return Number(expires) > Date.now()/1000 && timingSafeEqual(Buffer.from(signature),Buffer.from(sign(expires,key)));
}
const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
function validSpecialty(value) {
  return SPECIALTIES.includes(value) || (typeof value === 'string' && value.length <= 80 &&
    /^\p{L}[\p{L}\p{M} ().,\/\-–]*$/u.test(value));
}
function normalize(body) {
  const {id,day,initials,amount,method,specialty = "Не указано"} = body;
  if (!validId(id) || !date(day) || !/^(?:\p{L}\.){1,3}$/u.test(initials) ||
      !Number.isSafeInteger(amount) || amount < 1 || amount > 9999999900 || !METHODS.includes(method) || !validSpecialty(specialty)) return null;
  return {id,day,initials,amount,method,specialty};
}
function effective(row, correction) {
  if (!correction) return {...row, revision:0, history:[]};
  return {...row, specialty:correction.specialty, amount:correction.amount,
    revision:correction.revision, history:correction.history};
}
export function makeHandler(loadStore, password) {
  const key = typeof password === 'string' && password.length >= 16 ? hash(password) : null;
  return async request => {
    try {
      if (!key) return error('Онлайн-отчёт ещё не настроен.',503);
      const url = new URL(request.url);
      const action = url.searchParams.get('action') || 'records';
      if (request.method === 'POST') {
        if (request.headers.get('Origin') !== url.origin ||
            !/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') || '')) return error('Запрос отклонён.',403);
        const raw = await request.text();
        if (raw.length > 2048) return error('Запрос слишком большой.',413);
        let body;
        try { body = JSON.parse(raw); } catch { return error('Некорректные данные.',400); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return error('Некорректные данные.',400);
        if (action === 'login') {
          if (typeof body.password !== 'string' || !timingSafeEqual(hash(body.password),key)) return error('Неверный пароль.',403);
          const expires = String(Math.floor(Date.now()/1000) + SESSION_SECONDS);
          return json({},200,{'Set-Cookie':cookie(expires+'.'+sign(expires,key),SESSION_SECONDS)});
        }
        if (action === 'logout') return json({},200,{'Set-Cookie':cookie('',0)});
        if (!session(request,key)) return error('Войдите в онлайн-отчёт.',401);
        if (action === 'edit-service') {
          if (!date(body.day) || !validId(body.id) || !validSpecialty(body.specialty) ||
              !Number.isSafeInteger(body.amount) || body.amount < 1 || body.amount > 9999999900 ||
              !Number.isSafeInteger(body.revision) || body.revision < 0 ||
              !['Кассир','Администратор'].includes(body.actor) || body.confirmed !== true)
            return error('Проверьте специальность, сумму и подтверждение.',400);
          const store = loadStore();
          const recordKey = body.day+'/'+body.id;
          const [record, archived, edit] = await Promise.all([
            store.get(recordKey,{type:'json'}),store.get(recordKey+'.archived',{type:'json'}),
            store.getWithMetadata(recordKey+'.edit',{type:'json'})
          ]);
          if (!record || archived) return error('Запись недоступна для исправления.',404);
          const current = effective(record,edit?.data);
          if (current.revision !== body.revision) return error('Запись уже изменена. Обновите отчёт и проверьте сумму.',409);
          if (current.amount === body.amount && current.specialty === body.specialty)
            return json({record:current});
          const at = new Date().toISOString();
          const change = {at,day:new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Qyzylorda'}).format(new Date(at)),
            actor:body.actor,fromSpecialty:current.specialty || 'Не указано',toSpecialty:body.specialty,
            fromAmount:current.amount,toAmount:body.amount,delta:body.amount-current.amount};
          const next = {specialty:body.specialty,amount:body.amount,revision:current.revision+1,
            history:[...current.history,change]};
          const saved = await store.setJSON(recordKey+'.edit',next,edit ? {onlyIfMatch:edit.etag} : {onlyIfNew:true});
          if (!saved.modified) return error('Запись уже изменена. Обновите отчёт и проверьте сумму.',409);
          return json({record:effective(record,next)});
        }
        if (action === 'correct-date') {
          if (!date(body.day) || !date(body.newDay) || !validId(body.id)) return error('Проверьте дату записи.',400);
          const store = loadStore();
          const recordKey = body.day+'/'+body.id;
          const [record, archived] = await Promise.all([
            store.get(recordKey,{type:'json'}), store.get(recordKey+'.archived',{type:'json'})
          ]);
          if (!record || archived) return error('Запись недоступна для исправления.',404);
          await store.setJSON(recordKey+'.date',{day:body.newDay});
          return json({});
        }
        if (action === 'archive') {
          if (!date(body.day) || !validId(body.id)) return error('Некорректная запись.',400);
          const store = loadStore();
          const recordKey = body.day+'/'+body.id;
          if (await store.get(recordKey,{type:'json'})) {
            await store.setJSON(recordKey+'.archived',{archivedAt:new Date().toISOString()});
          }
          return json({});
        }
        const row = normalize(body);
        if (action !== 'records' || !row) return error('Некорректные данные оплаты.',400);
        const store = loadStore();
        const recordKey = row.day+'/'+row.id;
        if (await store.get(recordKey+'.archived',{type:'json'})) return json({archived:true});
        const existing = await store.get(recordKey,{type:'json'});
        if (!existing) await store.setJSON(recordKey,row,{onlyIfNew:true});
        else if (!existing.specialty || existing.specialty === 'Не указано') {
          const current = await store.getWithMetadata(recordKey,{type:'json'});
          if (current && (!current.data.specialty || current.data.specialty === 'Не указано'))
            await store.setJSON(recordKey,{...current.data,specialty:row.specialty},{onlyIfMatch:current.etag});
        }
        const saved = await store.get(recordKey,{type:'json'});
        const correction = await store.get(recordKey+'.edit',{type:'json'});
        return json({record:effective(saved,correction)},existing ? 200 : 201);
      }
      if (request.method !== 'GET' || action !== 'records') return error('Запрос не поддерживается.',405);
      if (!session(request,key)) return error('Войдите в онлайн-отчёт.',401);
      const start = url.searchParams.get('start'), end = url.searchParams.get('end');
      if (!date(start) || !date(end) || start > end) return error('Проверьте диапазон дат.',400);
      const store = loadStore();
      const {blobs} = await store.list();
      const archived = new Set(blobs.filter(({key})=>key.endsWith('.archived')).map(({key})=>key.slice(0,-9)));
      const corrections = new Set(blobs.filter(({key})=>key.endsWith('.date')).map(({key})=>key.slice(0,-5)));
      const inRange = day => day >= start && day <= end;
      const selected = blobs.filter(({key})=>!key.endsWith('.archived') && !key.endsWith('.date') && !key.endsWith('.edit') &&
        !archived.has(key) && (inRange(key.slice(0,10)) || corrections.has(key)));
      const records = [];
      for (let offset=0;offset<selected.length;offset+=24) {
        const batch = await Promise.all(selected.slice(offset,offset+24).map(async ({key})=>{
          const correction = corrections.has(key) ? await store.get(key+'.date',{type:'json'}) : null;
          const sourceDay = key.slice(0,10);
          const day = correction?.day || sourceDay;
          if (!inRange(day)) return null;
          const row = await store.get(key,{type:'json'});
          const edit = row ? await store.get(key+'.edit',{type:'json'}) : null;
          return row ? {...effective(row,edit),day,sourceDay} : null;
        }));
        records.push(...batch.filter(Boolean));
      }
      records.sort((a,b)=>b.day.localeCompare(a.day) || a.initials.localeCompare(b.initials));
      const adjustments = [];
      const editKeys = blobs.filter(({key})=>key.endsWith('.edit'));
      for (let offset=0;offset<editKeys.length;offset+=24) {
        const batch = await Promise.all(editKeys.slice(offset,offset+24).map(async ({key})=>{
          const edit = await store.get(key,{type:'json'});
          return (edit?.history || []).filter(change=>inRange(change.day))
            .map(change=>({...change,sourceDay:key.slice(0,10),archived:archived.has(key.slice(0,-5))}));
        }));
        adjustments.push(...batch.flat());
      }
      adjustments.sort((a,b)=>b.at.localeCompare(a.at));
      return json({records,adjustments});
    } catch {
      return error('Хранилище недоступно. Попробуйте ещё раз.',503);
    }
  };
}
export default makeHandler(() => getStore({name:'gp12-initials-report',consistency:'strong',region:'eu-central-1'}),process.env.GP12_REPORT_PASSWORD);
export const config = {path:'/api/report', rateLimit:{windowLimit:60,windowSize:60,aggregateBy:['ip','domain']}};
