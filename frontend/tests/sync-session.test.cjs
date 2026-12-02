const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');

function store(value) {
  const subscribers = new Set();
  return { value, set(next) { this.value = next; for (const subscriber of subscribers) subscriber(next); },
    subscribe(fn) { subscribers.add(fn); fn(this.value); return () => subscribers.delete(fn); } };
}

function table(key = 'id') {
  const rows = new Map();
  let sequence = 0;
  const copy = (value) => structuredClone(value);
  const api = {
    async put(row) { rows.set(row[key], copy(row)); },
    async add(row) { const id = ++sequence; rows.set(id, copy({ ...row, id })); return id; },
    async get(id) { const row = rows.get(id); return row && copy(row); },
    async toArray() { return [...rows.values()].map(copy); },
    async count() { return rows.size; },
    async clear() { rows.clear(); },
    async delete(id) { rows.delete(id); },
    async bulkDelete(ids) { ids.forEach((id) => rows.delete(id)); },
    async bulkPut(values) { for (const row of values) await api.put(row); },
    orderBy() { return api; },
    filter(predicate) {
      return { async count() { return [...rows.values()].filter(predicate).length; } };
    }
  };
  return api;
}

function load(name, dependencies, globals = {}) {
  const source = readFileSync(join(__dirname, '../src/lib', `${name}.ts`), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const module = { exports: {} };
  new Function('module', 'exports', 'require', ...Object.keys(globals), code)(module, module.exports, (id) => {
    if (!(id in dependencies)) throw new Error(`Unexpected import: ${id}`);
    return dependencies[id];
  }, ...Object.values(globals));
  return module.exports;
}

function setup(globals = {}) {
  const stores = {
    currentFarm: store({ id: 'farm-a', name: 'A', role: 'admin' }),
    online: store(true), syncing: store(false), sessionChanging: store(false),
    sessionNotice: store(null), pendingCount: store(0), lastSyncResult: store(null),
    syncError: store(null), syncWarnings: store([]), sessionUser: store({ id: 1 }),
    availableFarms: store([])
  };
  const db = {};
  const names = ['agreement_withdrawals', 'owners', 'brands', 'paddocks', 'paddock_movements', 'calvings', 'pasture_payments', 'lots', 'animals', 'agreements', 'sales', 'sale_payments', 'sale_expenses', 'weighings', 'milkings', 'daily_milk',
    'reproductive_events', 'health_events', 'outbox', 'sync_meta'];
  for (const name of names) db[name] = table(name === 'sync_meta' ? 'key' : 'id');
  db.tables = names.map((name) => db[name]);
  db.table = (name) => db[name];
  db.transaction = async (...args) => args.at(-1)();
  const api = {
    ApiError: class extends Error {},
    syncState: async () => ({ data_version: 0, farm_name: 'A' }),
    pull: async () => ({ sync_cursor: '2026-10-16T00:00:00Z' }),
    pushBatch: async () => ({}), logout: async () => {}
  };
  const dependencies = {
    '$app/environment': { browser: true },
    'svelte/store': { get: (s) => s.value },
    './api': api, './db': { db }, './stores': stores, './forms': load('forms', {}),
    '$app/navigation': { goto: async () => {} }
  };
  const sync = load('sync', dependencies, globals);
  return { stores, db, api, sync, dependencies };
}

test('an edit queued during upload survives acknowledgement and download', async () => {
  const { sync, db, api } = setup();
  await sync.enqueue('animals', { id: 'cow', name: 'Original' });
  api.pushBatch = async () => {
    await sync.enqueue('animals', { id: 'cow', name: 'Edited while uploading' });
    return { animals: [{ id: 'cow', status: 'updated' }] };
  };
  api.pull = async () => ({ animals: [{ id: 'cow', name: 'Old server copy' }],
    sync_cursor: '2026-10-16T00:00:00Z' });
  await sync.syncNow();
  assert.equal(await db.outbox.count(), 1);
  assert.equal((await db.outbox.toArray())[0].payload.name, 'Edited while uploading');
  assert.equal((await db.animals.get('cow')).name, 'Edited while uploading');
});

function pastureFixture() {
  const forms=load('forms',{}),dates=load('dates',{}),agreements=load('agreements',{'./forms':forms,'./dates':dates});
  const helper=load('pasture',{'./agreements':agreements,'./dates':dates,'./forms':forms});
  const agreement={id:'agreement',farm:'farm-a',kind:'pasture',currency:'NIO',partner_name:'Responsable',start_date:'2026-09-01',end_date:null,owner_share:'50.00',expenses:[],animals:Array.from({length:15},(_,i)=>({animal:`a${i}`,tag:`A${i}`,name:''}))};
  const draft={id:'rent',farm:'farm-a',agreement:'agreement',period:'2026-10-01',date:'2026-10-17',price_per_animal:'200,10',animal_ids:agreement.animals.map(a=>a.animal),notes:''};
  return {helper,agreements,agreement,draft};
}

test('monthly rent multiplies exact cents by selected animals and preserves the agreement', () => {
  const {helper,agreement,draft}=pastureFixture();const original=structuredClone(agreement);
  const payment=helper.validatePasturePayment(draft,agreement,[],'2026-10-17');
  assert.equal(payment.total,'3001.50');assert.equal(payment.currency,'NIO');assert.equal(payment.price_per_animal,'200.10');assert.deepEqual(agreement,original);
  assert.equal(helper.paymentAnimals({...payment,animal_ids:undefined,animals:[{animal:'a0'}]}).length,1);
  assert.equal(helper.rentTotal({...payment,total:undefined}),'3001.50');
});

test('monthly rent form saves real Svelte reactive animal selections without clone errors', async () => {
  const { proxy, snapshot } = await import('svelte/internal/client');
  const { helper, agreement, draft } = pastureFixture();
  const { sync, db } = setup();
  const selected = proxy([...draft.animal_ids]);
  const original = [...selected];
  assert.throws(() => structuredClone({ animal_ids: selected }), { name: 'DataCloneError' });

  // Execute the actual submit handler with Svelte's real proxy/snapshot runtime.
  // Helper-only tests use plain arrays and do not expose this browser failure.
  const component = readFileSync(join(__dirname, '../src/lib/components/PasturePayments.svelte'), 'utf8');
  const script = component.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
  const parsed = ts.createSourceFile('PasturePayments.ts', script, ts.ScriptTarget.Latest, true);
  const handler = parsed.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'save');
  assert.ok(handler, 'Monthly rent submit handler must exist');
  const code = ts.transpileModule(`
    const { agreement, selected, payments, id, period, date, price, notes,
      validatePasturePayment, cycleDate, enqueue, farmDate, $state } = context;
    const $currentFarm = { role: 'admin' };
    const eligible = agreement.animals;
    const pendingAgreement = false, editing = false;
    const errorMessage = (cause) => cause.message;
    let saving = false, error = '', message = '', pendingIds = [], show = true;
    ${handler.getText(parsed)}
    return save({ preventDefault() {} }).then(() => ({ error, message, pendingIds, show, saving }));
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const submit = new Function('context', code);
  const result = await submit({
    agreement, selected, payments: proxy([]), id: draft.id, period: draft.period.slice(0, 7),
    date: '2026-11-10', price: draft.price_per_animal, notes: draft.notes,
    validatePasturePayment: helper.validatePasturePayment,
    cycleDate: helper.cycleDate, enqueue: sync.enqueue, farmDate: () => '2026-11-17', $state: { snapshot }
  });

  assert.equal(result.error, '');
  assert.equal(result.show, false);
  assert.equal(result.saving, false);
  assert.deepEqual(result.pendingIds, [draft.id]);
  assert.deepEqual([...selected], original);
  const payment = await db.pasture_payments.get(draft.id);
  assert.equal(payment.total, '3001.50');
  assert.equal(payment.price_per_animal, '200.10');
  assert.deepEqual(payment.animal_ids, original);
  const queued = await db.outbox.toArray();
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].payload, payment);
});

test('monthly rent validates periods dates rates animal membership and overlapping pending receipts', () => {
  const {helper,agreement,draft}=pastureFixture();
  for(const patch of [{period:'2026-08-01'},{period:'2026-11-01'},{period:'2026-10-02'},{period:'2026-99-01'},{date:'2026-09-30'},{date:'2026-10-18'},{price_per_animal:'0'},{price_per_animal:'-1'},{price_per_animal:'1.001'},{animal_ids:[]},{animal_ids:['a0','a0']},{animal_ids:['other']},{farm:'other'},{notes:'x'.repeat(501)}])assert.throws(()=>helper.validatePasturePayment({...draft,...patch},agreement,[],'2026-10-17'),JSON.stringify(patch));
  const first=helper.validatePasturePayment({...draft,id:'first',animal_ids:['a0']},agreement,[],'2026-10-17');
  assert.throws(()=>helper.validatePasturePayment(draft,agreement,[first],'2026-10-17'),/mensualidad/);
  assert.equal(helper.validatePasturePayment({...draft,animal_ids:['a1']},agreement,[first],'2026-10-17').total,'200.10');
  assert.equal(helper.periodEnd('2028-02'),'2028-02-29');
});

test('rental costs enter the agreement and sale calculation exactly once including later rent', () => {
  const {agreements,agreement}=pastureFixture();
  agreement.pasture_costs=agreement.animals.map((a,i)=>({id:`rent${i}`,date:'2026-10-17',animal:a.animal,paid_by:'owner',amount:'200.10',concept:'Alquiler'}));
  assert.equal(agreements.agreementSettlement(agreement).owner_paid,'3001.50');
  const sales=load('sales',{'./agreements':agreements,'./forms':load('forms',{}),'./dates':load('dates',{})});
  const line={animal:'a0',tag:'A0',weight_kg:'200',price_per_kg:'100',expenses:[],agreement:'agreement'};
  const preview=sales.saleLinePreview(line,agreement);assert.equal(preview.settlement.expenses,'200.10');
  const sale={id:'sale',lines:[{...line,kind:'pasture',owner_share:'50.00',value:'20000.00',allocated_expenses:preview.allocated_expenses,subsequent_pasture_costs:[{id:'later',animal:'a0',amount:'300',paid_by:'owner'}]}]};
  const revised=sales.saleWithExpenses(sale,[]);assert.equal(revised.lines[0].expenses_total,'500.10');
  assert.equal(sales.saleWithExpenses(revised,[]).lines[0].expenses_total,'500.10');
});

test('rent eligibility preserves the month of exit and excludes animals that left before it', () => {
  const {helper,agreement}=pastureFixture();agreement.sale_receipts=[{date:'2026-09-30',animals:['a0']},{date:'2026-10-04',animals:['a1']}];
  const rows=helper.eligibleRentAnimals(agreement,[],'2026-10');assert.equal(rows.length,14);assert.ok(rows.some(a=>a.animal==='a1'));assert.ok(!rows.some(a=>a.animal==='a0'));
});

test('rental anniversary ledger deducts paid cycles before charging five final days', () => {
  const {helper,agreement}=pastureFixture();agreement.start_date='2026-10-10';
  const payment={id:'paid',agreement:agreement.id,period:'2026-10-01',date:'2026-11-10',price_per_animal:'300.00',animal_ids:['a0']};
  const statement=helper.rentStatement(agreement,'a0','2026-11-15','300',[payment]);
  assert.equal(statement.total,'350.00');assert.equal(statement.paid,'300.00');assert.equal(statement.balance,'50.00');
  assert.equal(statement.cycles[0].start,'2026-10-10');assert.equal(statement.cycles[0].end,'2026-11-10');assert.equal(statement.cycles[1].days,5);
  const unpaid=helper.rentStatement(agreement,'a0','2026-11-15','300',[]);
  assert.equal(unpaid.balance,'350.00');assert.equal(unpaid.stay_days,36);
  assert.deepEqual(payment,{id:'paid',agreement:agreement.id,period:'2026-10-01',date:'2026-11-10',price_per_animal:'300.00',animal_ids:['a0']});
});

test('anniversary cycles clamp month ends without drifting and full months have no extra day', () => {
  const {helper,agreement}=pastureFixture();agreement.start_date='2026-01-31';
  assert.equal(helper.nextCycle(agreement.start_date,'2026-01-31'),'2026-02-28');
  assert.equal(helper.nextCycle(agreement.start_date,'2026-02-28'),'2026-03-31');
  assert.equal(helper.cycleDate('2024-01-31','2024-02'),'2024-02-29');
  assert.equal(helper.rentStatement(agreement,'a0','2026-03-03','300',[]).total,'330.00');
  assert.equal(helper.rentStatement(agreement,'a0','2026-02-28','300',[]).total,'300.00');
  assert.equal(helper.rentCycles(agreement,'2026-02-27').length,0);
  assert.equal(helper.rentCycles(agreement,'2026-02-28').length,1);
});

test('new anniversary payments are due at completion and final fractions use the withdrawal tariff', () => {
  const {helper,agreement,draft}=pastureFixture();agreement.start_date='2026-10-10';
  const payment={...draft,animal_ids:['a0'],price_per_animal:'300',cycle_start:'2026-10-10',date:'2026-11-09'};
  assert.throws(()=>helper.validatePasturePayment(payment,agreement,[],'2026-12-01'),/cumplir/);
  assert.equal(helper.validatePasturePayment({...payment,date:'2026-11-10'},agreement,[],'2026-12-01').total,'300.00');
  agreement.withdrawals=[{animal:'a0',date:'2026-11-15',monthly_rate:'300.00'}];
  const final={...payment,period:'2026-11-01',cycle_start:'2026-11-10',date:'2026-11-15'};
  const paid=helper.validatePasturePayment(final,agreement,[],'2026-12-01');
  assert.equal(paid.total,'50.00');assert.equal(paid.animals[0].billing.days,5);assert.equal(paid.animals[0].amount,'50.00');
  assert.throws(()=>helper.validatePasturePayment({...final,price_per_animal:'200'},agreement,[],'2026-12-01'),/mensualidad confirmada/);
  assert.ok(!helper.eligibleRentAnimals(agreement,[],'2026-12').some(r=>r.animal==='a0'));
});

function withdrawalFixture() {
  const {helper:pasture,agreements,agreement}=pastureFixture();
  const forms=load('forms',{}),dates=load('dates',{});
  const sales=load('sales',{'./agreements':agreements,'./forms':forms,'./dates':dates});
  const withdrawals=load('withdrawals',{'./agreements':agreements,'./forms':forms,'./sales':sales,'./pasture':pasture});
  agreement.updated_at='2026-10-01T00:00:00Z';agreement.kind='weight_gain';agreement.status='active';
  for(const row of agreement.animals)row.initial_weight='180.00';
  const animal={id:'a0',farm:agreement.farm,status:'active',updated_at:'2026-10-01T00:00:00Z',paddock:'old',paddock_since:'2026-09-01'};
  const draft={id:'return',farm:agreement.farm,agreement:agreement.id,animal:animal.id,date:'2026-11-15',destination:'home',reason:'Regreso',notes:'',animal_version:animal.updated_at,agreement_version:agreement.updated_at,final_weight:'280',price_per_kg:'100',monthly_rate:null};
  return {withdrawals,agreements,agreement,animal,draft};
}

test('individual withdrawal previews settlement and validates dates versions and explicit losses', () => {
  const {withdrawals,agreement,animal,draft}=withdrawalFixture();
  const original=structuredClone(agreement);
  const data=withdrawals.validateWithdrawal(draft,agreement,animal,[],'2026-12-01');
  assert.equal(data.final_weight,'280.00');assert.equal(data.price_per_kg,'100.00');
  assert.equal(withdrawals.withdrawalPreview(data,agreement,[]).settlement.partner_total,'5000.00');
  assert.deepEqual(agreement,original);
  for(const patch of [{destination:''},{reason:''},{date:'2026-08-01'},{animal_version:'stale'},{agreement_version:'stale'},{final_weight:null},{final_weight:'1'}])assert.throws(()=>withdrawals.validateWithdrawal({...draft,...patch},agreement,animal,[],'2026-12-01'));
  assert.equal(withdrawals.validateWithdrawal({...draft,final_weight:'1',accept_loss:true},agreement,animal,[],'2026-12-01').accept_loss,true);
  agreement.withdrawals=[{...data}];
  assert.equal(withdrawalFixture().agreements.animalInStay(agreement,animal.id),false);
  assert.equal(agreement.animals.length,15);
  assert.throws(()=>withdrawals.validateWithdrawal(draft,agreement,animal,[],'2026-12-01'));
});

test('offline withdrawal is admin only and changes no animal location until authoritative confirmation', async () => {
  const {sync,db,api,stores}=setup();const {withdrawals,agreement,animal,draft}=withdrawalFixture();
  await db.animals.put(animal);await db.agreements.put(agreement);
  const data=withdrawals.validateWithdrawal(draft,agreement,animal,[],'2026-12-01');
  stores.currentFarm.value.role='technician';await assert.rejects(sync.enqueue('agreement_withdrawals',data),/rol/);
  stores.currentFarm.value.role='admin';await sync.enqueue('agreement_withdrawals',data);
  assert.equal((await db.animals.get(animal.id)).paddock,'old');assert.equal((await db.agreements.get(agreement.id)).animals.length,15);
  api.syncState=async()=>{throw new TypeError('Offline');};await sync.syncNow();assert.equal(await db.outbox.count(),1);
  api.financialReceipt=async()=>({record:{...data,result:{movement:'server-confirmed'}}});
  assert.equal(await sync.reviewFinancialPending('agreement_withdrawals',data.id),true);
  assert.equal(await db.outbox.count(),0);assert.equal((await db.agreement_withdrawals.get(data.id)).result.movement,'server-confirmed');
});

test('withdrawal upload waits for compatible server and recovers acknowledgement without replaying location', async()=>{
  const {sync,db,api,stores}=setup();const {withdrawals,agreement,animal,draft}=withdrawalFixture();
  const data=withdrawals.validateWithdrawal(draft,agreement,animal,[],'2026-12-01');
  await db.animals.put(animal);await sync.enqueue('agreement_withdrawals',data);
  let uploads=0;api.pushBatch=async()=>{uploads++;return {agreement_withdrawals:[{id:data.id}]};};
  await sync.syncNow();assert.equal(uploads,0);assert.equal(await db.outbox.count(),1);assert.match(stores.syncError.value,/actualizando/);
  api.syncState=async()=>({data_version:0,farm_name:'A',features:['agreement-withdrawals-v1']});
  api.pull=async()=>({agreement_withdrawals:[{...data,result:{movement:'confirmed'}}],animals:[{...animal,paddock:'home'}],sync_cursor:'2026-12-01T00:00:00Z'});
  await sync.syncNow();assert.equal(uploads,1);assert.equal(await db.outbox.count(),0);assert.equal((await db.animals.get(animal.id)).paddock,'home');
});

test('withdrawal lists validate every animal before queueing and reject duplicates or mixed destinations',()=>{
  const {withdrawals,agreement,animal,draft}=withdrawalFixture();const other={...animal,id:'a1'};
  const inputs=[draft,{...draft,id:'second',animal:other.id}];
  const rows=withdrawals.validateWithdrawalBatch(inputs,agreement,[animal,other],[],'2026-12-01','batch');
  assert.equal(rows.length,2);assert.ok(rows.every(r=>r.batch_id==='batch'&&r.batch_size===2));
  assert.throws(()=>withdrawals.validateWithdrawalBatch([draft,{...inputs[1],final_weight:null}],agreement,[animal,other],[],'2026-12-01','batch'),/A1/);
  assert.throws(()=>withdrawals.validateWithdrawalBatch([draft,{...inputs[1],animal:animal.id}],agreement,[animal,other],[],'2026-12-01','batch'),/repetidos/);
  assert.throws(()=>withdrawals.validateWithdrawalBatch([draft,{...inputs[1],destination:'different'}],agreement,[animal,other],[],'2026-12-01','batch'),/destino/);
});

test('synchronization sends a twenty five animal withdrawal list whole despite the ordinary chunk limit',async()=>{
  const {sync,db,api}=setup();
  const list=Array.from({length:25},(_,i)=>({id:`return-${i}`,animal:`a${i}`,batch_id:'group',batch_size:25}));
  await sync.enqueueMany(Array.from({length:19},(_,i)=>({collection:'owners',payload:{id:`owner-${i}`}})));
  await sync.enqueueMany(list.map(payload=>({collection:'agreement_withdrawals',payload})));
  const calls=[];api.syncState=async()=>({data_version:0,farm_name:'A',features:['agreement-withdrawals-v1','agreement-withdrawal-batches-v1']});
  api.pushBatch=async(_farm,collections)=>{calls.push(collections);return Object.fromEntries(Object.entries(collections).map(([key,rows])=>[key,rows.map(r=>({id:r.id}))]));};
  await sync.syncNow();
  assert.equal(calls.length,2);assert.equal(calls[0].owners.length,19);assert.equal(calls[1].agreement_withdrawals.length,25);assert.equal(await db.outbox.count(),0);
});

test('partial acknowledgement never removes part of a withdrawal list and complete receipt recovers it',async()=>{
  const {sync,db,api}=setup();const rows=Array.from({length:25},(_,i)=>({id:`return-${i}`,animal:`a${i}`,batch_id:'group',batch_size:25}));
  await sync.enqueueMany(rows.map(payload=>({collection:'agreement_withdrawals',payload})));
  api.syncState=async()=>({data_version:0,farm_name:'A',features:['agreement-withdrawals-v1','agreement-withdrawal-batches-v1']});
  api.pushBatch=async()=>({agreement_withdrawals:rows.slice(0,24).map(r=>({id:r.id}))});
  await sync.syncNow();assert.equal(await db.outbox.count(),25);
  api.withdrawalBatchReceipt=async()=>({records:[]});assert.equal(await sync.reviewWithdrawalBatch('group',rows.map(r=>r.id)),false);assert.equal(await db.outbox.count(),25);
  api.withdrawalBatchReceipt=async()=>({records:rows.map(r=>({...r,result:{movement:'one-movement'}}))});
  assert.equal(await sync.reviewWithdrawalBatch('group',rows.map(r=>r.id)),true);assert.equal(await db.outbox.count(),0);assert.equal(await db.agreement_withdrawals.count(),25);
});

test('editing an unconfirmed withdrawal list replaces all previous pending members',async()=>{
  const {sync,db}=setup();
  await sync.enqueueMany([{collection:'agreement_withdrawals',payload:{id:'a',batch_id:'group',batch_size:2}},{collection:'agreement_withdrawals',payload:{id:'b',batch_id:'group',batch_size:2}}]);
  await sync.enqueueMany([{collection:'agreement_withdrawals',payload:{id:'a',batch_id:'group',batch_size:2}},{collection:'agreement_withdrawals',payload:{id:'c',batch_id:'group',batch_size:2}}],['a','b']);
  assert.equal(await db.outbox.count(),2);assert.equal(await db.agreement_withdrawals.get('b'),undefined);assert.ok(await db.agreement_withdrawals.get('c'));
  const pending=await db.outbox.toArray();assert.equal(sync.uploadChunks(pending).length,1);
  assert.throws(()=>sync.uploadChunks(pending.slice(0,1)),/incompleta/);
});

test('rental payments require admin and remain recoverable after losing the confirmation', async () => {
  const {sync,db,api,stores}=setup();const {helper,agreement,draft}=pastureFixture();const payment=helper.validatePasturePayment(draft,agreement,[],'2026-10-17');
  stores.currentFarm.value.role='technician';await assert.rejects(sync.enqueue('pasture_payments',payment),/rol/);
  stores.currentFarm.value.role='admin';await sync.enqueue('pasture_payments',payment);
  api.pushBatch=async()=>{throw new TypeError('Lost response');};await sync.syncNow();assert.equal(await db.outbox.count(),1);
  api.financialReceipt=async()=>({record:{...payment,updated_at:'confirmed'}});
  assert.equal(await sync.reviewFinancialPending('pasture_payments',payment.id),true);assert.equal(await db.outbox.count(),0);assert.equal((await db.pasture_payments.get(payment.id)).total,'3001.50');
});

function healthLotFixture() {
  const helper=load('lot-health',{'./forms':load('forms',{}),'./dates':load('dates',{})});
  const animals=[{id:'cow1',farm:'farm-a',lot:'lot',tag:'A1',status:'active',birth_date:'2026-01-01'},{id:'cow2',farm:'farm-a',lot:'lot',tag:'A2',status:'active',birth_date:null},{id:'sold',farm:'farm-a',lot:'lot',tag:'A3',status:'sold'}];
  const draft={farm:'farm-a',lot:'lot',date:'2026-10-17',type:'vaccine',product:' Producto DEMO ',withdrawal:'7',selected:['cow1','cow2'],doses:{cow1:' 2 ml ',cow2:'3 ml'},eventIds:{cow1:'event1',cow2:'event2'}};
  return {helper,animals,draft};
}

test('lot health records share product and withdrawal but retain each animal dose and stable id', () => {
  const {helper,animals,draft}=healthLotFixture();const before=structuredClone(draft);
  const records=helper.buildLotHealthEvents(draft,animals,'2026-10-17');
  assert.deepEqual(records.map(r=>[r.id,r.animal,r.product,r.dose,r.withdrawal_end_date]),[['event1','cow1','Producto DEMO','2 ml','2026-10-24'],['event2','cow2','Producto DEMO','3 ml','2026-10-24']]);
  assert.deepEqual(draft,before);assert.deepEqual(helper.buildLotHealthEvents(draft,animals,'2026-10-17'),records);
  assert.equal(helper.buildLotHealthEvents({...draft,selected:['cow2'],withdrawal:'0'},animals,'2026-10-17')[0].withdrawal_end_date,null);
});

test('lot health rejects incomplete doses stale membership inactive animals and invalid dates before writing', () => {
  const {helper,animals,draft}=healthLotFixture();
  for(const patch of [{doses:{cow1:'2 ml'}},{doses:{cow1:'2 ml',cow2:' '.repeat(2)}},{doses:{cow1:'2 ml',cow2:'x'.repeat(101)}},{product:''},{product:'x'.repeat(151)},{type:'other'},{date:'2026-10-18'},{date:'2026-02-30'},{date:'2025-01-01'},{withdrawal:'-1'},{withdrawal:'1.5'},{withdrawal:'3651'},{selected:[]},{selected:['cow1','cow1']},{selected:['sold']},{lot:'other'},{farm:'other'},{eventIds:{cow1:'same',cow2:'same'}}]) assert.throws(()=>helper.buildLotHealthEvents({...draft,...patch},animals,'2026-10-17'),JSON.stringify(patch));
});

test('lot health detects likely duplicates including unsent events but ignores its own saved records', () => {
  const {helper}=healthLotFixture();
  const events=[{id:'old',animal:'cow1',product:'  PRODUCTO DEMO ',date:'2026-10-17',type:'vaccine'},{id:'old2',animal:'cow1',product:'Producto DEMO',date:'2026-10-17',type:'vaccine'},{id:'other',animal:'cow2',product:'Otro',date:'2026-10-17',type:'vaccine'}];
  assert.deepEqual(helper.existingLotHealthAnimals(events,['cow1','cow2'],'2026-10-17','vaccine','Producto DEMO'),['cow1']);
  assert.deepEqual(helper.existingLotHealthAnimals(events,['cow1'],'2026-10-16','vaccine','Producto DEMO'),[]);
  assert.deepEqual(helper.existingLotHealthAnimals(events,['cow1'],'2026-10-17','deworming','Producto DEMO'),[]);
  assert.deepEqual(helper.existingLotHealthAnimals(events,['cow1'],'2026-10-17','vaccine','Producto DEMO',['old','old2']),[]);
});

test('a health lot larger than a sync chunk retries a lost response without duplicate events or losing doses', async () => {
  const {sync,db,api}=setup();const server=new Map();
  const writes=Array.from({length:25},(_,i)=>({collection:'health_events',payload:{id:`event${i}`,animal:`cow${i}`,type:'vaccine',product:'DEMO',dose:`${i+1} ml`,date:'2026-10-17',withdrawal_days:0}}));
  await sync.enqueueMany(writes);assert.equal(await db.outbox.count(),25);
  let calls=0;api.pushBatch=async(_farm,collections)=>{calls++;for(const r of collections.health_events)server.set(r.id,structuredClone(r));if(calls===2)throw new TypeError('Response lost');return {health_events:collections.health_events.map(r=>({id:r.id,status:'created'}))};};
  api.pull=async()=>({health_events:[...server.values()]});
  await sync.syncNow();assert.equal(await db.outbox.count(),5);assert.equal(server.size,25);
  await sync.syncNow();assert.equal(await db.outbox.count(),0);assert.equal(server.size,25);assert.equal((await db.health_events.get('event24')).dose,'25 ml');
});

test('technicians can save an entire health lot while operator permission failure writes nothing', async () => {
  const {sync,db,stores}=setup();const {helper,animals,draft}=healthLotFixture();
  const records=helper.buildLotHealthEvents(draft,animals,'2026-10-17').map(payload=>({collection:'health_events',payload}));
  stores.currentFarm.value.role='operator';await assert.rejects(sync.enqueueMany(records),/rol/);assert.equal(await db.health_events.count(),0);assert.equal(await db.outbox.count(),0);
  stores.currentFarm.value.role='technician';await sync.enqueueMany(records);assert.equal(await db.health_events.count(),2);assert.equal(await db.outbox.count(),2);
});

test('paddock settings and occupancy preserve unknown entry dates and warn at the limit', () => {
  const { paddockSettings, occupation } = load('paddocks', { './forms': load('forms', {}) });
  assert.deepEqual(paddockSettings('5,50','mz','3'), { area:'5.50',area_unit:'mz',max_occupation_days:3 });
  assert.deepEqual(paddockSettings('','ha',''), { area:null,area_unit:'ha',max_occupation_days:null });
  for (const args of [['0','mz','3'],['3','acre','3'],['3','ha','0'],['3','ha','1.5'],['3','ha','3651']]) assert.throws(() => paddockSettings(...args));
  const state=occupation({id:'north',max_occupation_days:3},[{status:'active',paddock:'north',paddock_since:'2026-10-14'},{status:'active',paddock:'north'},{status:'sold',paddock:'north',paddock_since:'2020-01-01'}],'2026-10-17');
  assert.deepEqual(state,{count:2,days:3,unknown:1,limitReached:true});
  assert.equal(occupation({id:'empty'},[],'2026-10-17').days,null);
});

test('movement selection captures origins and revision markers without changing animals or lot', () => {
  const { movementRows }=load('paddocks',{'./forms':load('forms',{})});
  const a={id:'cow',tag:'C1',status:'active',lot:'lot',paddock:'north',paddock_movement:'old',paddock_since:'2026-10-15'};
  assert.deepEqual(movementRows([a],['cow'],'south','2026-10-17','2026-10-17','lot'),[{animal:'cow',from_paddock:'north',previous_movement:'old'}]);
  assert.equal(a.paddock,'north');assert.equal(a.lot,'lot');
  for (const args of [[[], 'south','2026-10-17'],[['cow','cow'],'south','2026-10-17'],[['cow'],'north','2026-10-17'],[['cow'],'south','2026-10-14'],[['cow'],'south','2026-10-18']]) assert.throws(()=>movementRows([a],...args,'2026-10-17','lot'));
  assert.throws(()=>movementRows([{...a,status:'sold'}],['cow'],'south','2026-10-17','2026-10-17','lot'));
});

test('offline paddock transfers preserve pending history and use server-confirmed animal locations', async () => {
  const { sync,db,api,stores }=setup(); stores.currentFarm.value.role='technician';
  await db.animals.put({id:'cow',paddock:'north',lot:'lot'});
  await sync.enqueue('paddock_movements',{id:'move',date:'2026-10-17',destination:'south',lot:'lot',animals:[{animal:'cow',from_paddock:'north',previous_movement:null}]});
  assert.equal((await db.animals.get('cow')).paddock,'north');
  api.pushBatch=async()=>{throw new TypeError('offline');}; await sync.syncNow(); assert.equal(await db.outbox.count(),1);
  api.pushBatch=async()=>({paddock_movements:[{id:'move',status:'created'}]});
  api.pull=async()=>({animals:[{id:'cow',paddock:'south',lot:'lot',paddock_since:'2026-10-17'}],paddock_movements:[{id:'move',destination:'south'}]});
  await sync.syncNow();assert.equal(await db.outbox.count(),0);assert.equal((await db.animals.get('cow')).paddock,'south');
  stores.currentFarm.value.role='operator';await assert.rejects(sync.enqueue('paddock_movements',{id:'forbidden'}),/rol/);
});

test('reviewing a transfer after a lost response retrieves receipt before replacing pending data', async () => {
  const {sync,db,api,stores}=setup();stores.currentFarm.value.role='technician';
  await sync.enqueue('paddock_movements',{id:'move',destination:'south'});
  api.financialReceipt=async()=>({record:{id:'move',destination:'south',updated_at:'confirmed'}});
  assert.equal(await sync.reviewFinancialPending('paddock_movements','move'),true);
  assert.equal(await db.outbox.count(),0);assert.equal((await db.paddock_movements.get('move')).updated_at,'confirmed');
  await assert.rejects(sync.reviewFinancialPending('sales','x'),/rol/);
});

test('discarding an unconfirmed transfer requires an authoritative response and preserves confirmed history', async () => {
  const {sync,db,api}=setup();await sync.enqueue('paddock_movements',{id:'move',destination:'south'});
  api.financialReceipt=async()=>{throw new TypeError('offline');};
  await assert.rejects(sync.reviewFinancialPending('paddock_movements','move',true));assert.equal(await db.outbox.count(),1);
  api.financialReceipt=async()=>({record:null});
  assert.equal(await sync.reviewFinancialPending('paddock_movements','move',true),false);assert.equal(await db.outbox.count(),0);assert.equal(await db.paddock_movements.get('move'),undefined);
  await sync.enqueue('paddock_movements',{id:'done',destination:'south'});
  api.financialReceipt=async()=>({record:{id:'done',destination:'south',updated_at:'confirmed'}});
  assert.equal(await sync.reviewFinancialPending('paddock_movements','done',true),true);assert.equal((await db.paddock_movements.get('done')).updated_at,'confirmed');
});

test('multiple offline edits to the same record upload only its latest version', async () => {
  const { sync, db, api } = setup();
  await sync.enqueue('animals', { id: 'cow', name: 'First' });
  await sync.enqueue('animals', { id: 'cow', name: 'Latest' });
  api.pushBatch = async (_farm, collections) => {
    assert.deepEqual(collections.animals, [{ id: 'cow', name: 'Latest', farm: 'farm-a' }]);
    return { animals: [{ id: 'cow', status: 'created' }] };
  };
  await sync.syncNow();
  assert.equal(await db.outbox.count(), 0);
});

test('new sync ignores the old device cursor and saves the server cursor', async () => {
  const { sync, db, api } = setup();
  await db.sync_meta.put({ key: 'last_pull_at', value: '2099-01-01T00:00:00Z' });
  const cursors = [];
  api.pull = async (_farm, since) => {
    cursors.push(since);
    return { sync_cursor: '2026-10-16T00:00:00Z' };
  };
  await sync.syncNow();
  await sync.syncNow();
  assert.deepEqual(cursors, [undefined, '2026-10-16T00:00:00Z']);
});

test('failed download leaves the previous cursor intact', async () => {
  const { sync, db, api } = setup();
  await db.sync_meta.put({ key: 'last_pull_server_at_v12', value: 'previous' });
  api.pull = async () => { throw new TypeError('offline'); };
  await sync.syncNow();
  assert.equal((await db.sync_meta.get('last_pull_server_at_v12')).value, 'previous');
});

test('pending merged milking is retained for the next upload', async () => {
  const { sync, db, api } = setup();
  await sync.enqueue('milkings', { id: 'local', liters: '5' });
  api.pushBatch = async () => {
    await sync.enqueue('milkings', { id: 'local', liters: '8' });
    return { milkings: [{ id: 'local', status: 'updated', merged_into: 'server' }] };
  };
  await sync.syncNow();
  assert.equal((await db.milkings.get('local')).liters, '8');
  assert.equal(await db.outbox.count(), 1);
});

test('logout and switching farms preserve pending data', async () => {
  const { db, stores, dependencies } = setup();
  const session = load('session', { ...dependencies, './sync': { syncNow: async () => {} } });
  await db.outbox.add({ record_id: 'cow' });
  await db.animals.put({ id: 'cow' });
  assert.equal(await session.logoutAndWipe(), false);
  assert.equal(await session.switchFarm({ id: 'farm-b', name: 'B', role: 'admin' }), false);
  assert.equal(stores.currentFarm.value.id, 'farm-a');
  assert.equal(await db.outbox.count(), 1);
  assert.ok(await db.animals.get('cow'));
  assert.match(stores.sessionNotice.value, /pendientes/);
});

test('an active sync blocks session changes', async () => {
  const { stores, dependencies, db } = setup();
  const session = load('session', { ...dependencies, './sync': { syncNow: async () => {} } });
  await db.animals.put({ id: 'cow' });
  stores.syncing.set(true);
  assert.equal(await session.logoutAndWipe(), false);
  assert.ok(await db.animals.get('cow'));
});

test('session changes clear only a fully synced database and release the lock', async () => {
  const { stores, dependencies, db } = setup();
  let syncs = 0;
  const session = load('session', { ...dependencies, './sync': { syncNow: async () => { syncs++; } } });
  await db.animals.put({ id: 'cow' });
  assert.equal(await session.switchFarm({ id: 'farm-b', name: 'B', role: 'admin' }), true);
  assert.equal(stores.currentFarm.value.id, 'farm-b');
  assert.equal(await db.animals.count(), 0);
  assert.equal(stores.sessionChanging.value, false);
  assert.equal(syncs, 1);
});

test('forms cannot enqueue while a session change is clearing local data', async () => {
  const { sync, stores, db } = setup();
  stores.sessionChanging.set(true);
  await assert.rejects(sync.enqueue('animals', { id: 'cow' }), /cambio de sesión/);
  assert.equal(await db.outbox.count(), 0);
});

test('new offline animals retain their farm and appear in farm-scoped queries', async () => {
  const { sync, db } = setup();
  await sync.enqueue('animals', { id: 'new-calf', tag: 'NI-100' });
  assert.equal((await db.animals.get('new-calf')).farm, 'farm-a');
  assert.equal((await db.outbox.toArray())[0].payload.farm, 'farm-a');
});

test('saving without an assigned farm cannot orphan data', async () => {
  const { sync, db, stores } = setup();
  stores.currentFarm.set(null);
  await assert.rejects(sync.enqueue('animals', { id: 'calf' }), /finca/);
  assert.equal(await db.animals.count(), 0);
});

test('business dates remain on the Nicaragua day after midnight UTC', () => {
  const { farmDate, addDateDays } = load('dates', {});
  assert.equal(farmDate(new Date('2026-10-16T02:30:00Z')), '2026-10-15');
  assert.equal(farmDate(new Date('2026-10-16T06:01:00Z')), '2026-10-16');
  assert.equal(addDateDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDateDays('2024-02-28', 1), '2024-02-29');
});

test('operators cannot queue animal edits that the API would reject', async () => {
  const { sync, db, stores } = setup();
  stores.currentFarm.set({ id: 'farm-a', role: 'operator' });
  await assert.rejects(sync.enqueue('animals', { id: 'cow' }), /rol/);
  assert.equal(await db.outbox.count(), 0);
  await sync.enqueue('weighings', { id: 'weight', animal: 'cow', weight_kg: '200' });
  assert.equal(await db.outbox.count(), 1);
});
const verifiedUser = { id: 1, username: 'boss', farms: [{ farm: 'farm-a', farm_name: 'A', role: 'admin' }] };
test('lot and bulk writes retain their farm and upload lot before dependent animals', async () => {
  const { sync, db, api } = setup();
  await sync.enqueueMany([{ collection: 'lots', payload: { id: 'lot', name: 'Reemplazo' } }, ...Array.from({ length: 25 }, (_, i) => ({ collection: 'animals', payload: { id: `cow-${i}`, lot: 'lot' } }))]);
  let calls = 0;
  api.pushBatch = async (_farm, collections) => {
    calls++;
    if (calls === 1) assert.equal(collections.lots[0].id, 'lot');
    for (const a of collections.animals) assert.equal(a.farm, 'farm-a');
    return Object.fromEntries(Object.entries(collections).map(([name, rows]) => [name, rows.map(row => ({ id: row.id, status: 'created' }))]));
  };
  await sync.syncNow();
  assert.equal(calls, 2); assert.equal(await db.outbox.count(), 0); assert.equal(await db.animals.count(), 25);
});
test('insufficient role rejects the entire local operation before writing', async () => {
  const { sync, db, stores } = setup(); stores.currentFarm.set({ id: 'farm-a', role: 'operator' });
  await assert.rejects(sync.enqueueMany([{ collection: 'weighings', payload: { id: 'w' } }, { collection: 'lots', payload: { id: 'lot' } }]), /rol/);
  assert.equal(await db.outbox.count(), 0); assert.equal(await db.weighings.count(), 0);
});
test('recent verified session reopens offline without extending validity', async () => {
  const { db, api, stores, dependencies } = setup(); const session = load('session', { ...dependencies, './sync': { syncNow: async () => {} } });
  api.me = async () => verifiedUser; await session.restoreSession();
  const snapshot = (await db.sync_meta.get('offline_session_v1')).value;
  stores.sessionUser.set(null); stores.currentFarm.set(null); api.me = async () => { throw new TypeError('offline'); };
  await session.restoreSession(); assert.equal(stores.currentFarm.value.id, 'farm-a'); assert.equal((await db.sync_meta.get('offline_session_v1')).value, snapshot);
});
test('expired offline verification and server rejection cannot reopen cached access', async () => {
  const { db, api, dependencies } = setup(); const session = load('session', { ...dependencies, './sync': { syncNow: async () => {} } });
  await db.sync_meta.put({ key: 'offline_session_v1', value: JSON.stringify({ user: verifiedUser, farmId: 'farm-a', verifiedAt: Date.now() - 15 * 86400000 }) });
  api.me = async () => { throw new TypeError('offline'); }; await assert.rejects(session.restoreSession(), /internet/);
  api.me = async () => { throw new api.ApiError('401'); }; await assert.rejects(session.restoreSession(), /401/);
});
test('switching accounts preserves the original user pending work', async () => {
  const { db, dependencies, stores } = setup(); const session = load('session', { ...dependencies, './sync': { syncNow: async () => {} } });
  await session.acceptUser(verifiedUser); await db.outbox.add({ record_id: 'cow' });
  await assert.rejects(session.acceptUser({ ...verifiedUser, id: 2 }), /pendientes/); assert.equal(stores.sessionUser.value.id, 1); assert.equal(await db.outbox.count(), 1);
});
test('forms reject impossible dates and invalid numeric quantities', () => {
  const { validDate, decimalValue } = load('forms', {}); assert.equal(validDate('2026-02-30'), false); assert.equal(validDate('2024-02-29'), true); assert.equal(decimalValue('12,50'), 12.5);
  assert.equal(decimalValue('0', true), 0); for (const v of ['-1', 'NaN', 'Infinity', '2.123', '', '1e3', '0']) assert.throws(() => decimalValue(v));
});
function reportDeps(weighings = [], events = []) {
  const dates = load('dates', {}); const animals = [{ id: 'cow', farm: 'farm-a', status: 'active', sex: 'H', category: 'cow_lactating' }];
  const db = { animals: { where: () => ({ equals: () => ({ toArray: async () => animals }) }) }, weighings: { toArray: async () => weighings }, reproductive_events: { toArray: async () => events } };
  return { './dates': dates, '$lib/dates': dates, './db': { db }, '$app/environment': { browser: true } };
}
test('weight alerts require distinct dates and use the latest updated reading per date', async () => {
  let report = load('reports', reportDeps([{ animal: 'cow', date: '2026-10-01', weight_kg: '100' }, { animal: 'cow', date: '2026-10-01', weight_kg: '90' }]));
  assert.deepEqual(await report.gmdAlerts('farm-a'), []);
  report = load('reports', reportDeps([{ animal: 'cow', date: '2026-09-01', weight_kg: '100' }, { animal: 'cow', date: '2026-10-01', weight_kg: '110', updated_at: '2026-10-01T00:00:00Z' }, { animal: 'cow', date: '2026-10-01', weight_kg: '90', updated_at: '2026-10-01T02:00:00Z' }]));
  const rows = await report.gmdAlerts('farm-a'); assert.equal(rows[0].lastWeight, 90); assert.equal(rows[0].days, 30);
});

test('weight reports ignore superseded automatic observations after a sale or correction',async()=>{
  const report=load('reports',reportDeps([{animal:'cow',date:'2026-09-01',weight_kg:'345',source_type:'agreement_initial'},
    {animal:'cow',date:'2026-10-04',weight_kg:'401',source_type:'sale'},
    {animal:'cow',date:'2026-10-05',weight_kg:'100',source_type:'agreement_final',voided:true}]));
  assert.deepEqual(await report.gmdAlerts('farm-a'),[]);
});
test('calving, abortion and empty diagnoses cancel an old calving forecast', async () => {
  const { farmDate, addDateDays } = load('dates', {}); const today = farmDate();
  const service = { animal: 'cow', type: 'service', date: addDateDays(today, -270), estimated_calving_date: addDateDays(today, 13) };
  for (const type of ['calving', 'abortion', 'palpation']) {
    const report = load('alerts', reportDeps([], [service, { animal: 'cow', date: today, type, palpation_result: 'empty' }]));
    assert.equal((await report.computeReproAlerts('farm-a')).calvingSoon.length, 0);
  }
});


test('a temporary API failure does not permanently lock out manual or automatic retries', async () => {
  const { sync, api, stores } = setup();
  stores.online.set(false);
  let retried = false;
  api.pull = async () => { retried = true; stores.online.set(true); return { sync_cursor: 'recovered' }; };
  await sync.syncNow();
  assert.equal(retried, true);
  assert.equal(stores.online.value, true);
});


test('server reset clears stale records and pending uploads before any push', async () => {
  const { sync, db, api, stores } = setup();
  await sync.enqueue('animals', { id: 'old-test' });
  await db.sync_meta.put({ key: 'last_pull_server_at_v12', value: 'old-cursor' });
  api.syncState = async () => ({ data_version: 1, farm_name: 'Finca La Bendición' });
  let pushed = false;
  api.pushBatch = async () => { pushed = true; return {}; };
  api.pull = async (_farm, since) => { assert.equal(since, undefined); return { animals: [{ id: 'real-cow', farm: 'farm-a' }], sync_cursor: 'new-cursor' }; };
  await sync.syncNow();
  assert.equal(pushed, false);
  assert.equal(await db.outbox.count(), 0);
  assert.equal(await db.animals.get('old-test'), undefined);
  assert.ok(await db.animals.get('real-cow'));
  assert.equal(stores.currentFarm.value.name, 'Finca La Bendición');
  assert.equal((await db.sync_meta.get('farm_data_version:farm-a')).value, '1');
});

test('current-version offline records survive sync and include their version on upload', async () => {
  const { sync, db, api } = setup();
  await db.sync_meta.put({ key: 'farm_data_version:farm-a', value: '1' });
  await sync.enqueue('animals', { id: 'real-cow' });
  api.syncState = async () => ({ data_version: 1, farm_name: 'Real farm' });
  api.pushBatch = async (_farm, data, version) => { assert.equal(version, 1); assert.equal(data.animals[0].id, 'real-cow'); return { animals: [{ id: 'real-cow', status: 'created' }] }; };
  await sync.syncNow();
  assert.equal(await db.outbox.count(), 0);
  assert.ok(await db.animals.get('real-cow'));
});

test('an unreachable reset check preserves local data and does not upload', async () => {
  const { sync, db, api } = setup();
  await sync.enqueue('animals', { id: 'pending' });
  api.syncState = async () => { throw new TypeError('offline'); };
  api.pushBatch = async () => { assert.fail('must not upload without checking reset version'); };
  await sync.syncNow();
  assert.equal(await db.outbox.count(), 1);
  assert.ok(await db.animals.get('pending'));
});

test('a server version rollback cannot erase current real records', async () => {
  const { sync, db, api } = setup();
  await db.sync_meta.put({ key: 'farm_data_version:farm-a', value: '1' });
  await sync.enqueue('animals', { id: 'real-cow' });
  api.syncState = async () => ({ data_version: 0, farm_name: 'Old server' });
  api.pushBatch = async () => { assert.fail('must not upload to an old database version'); };
  await sync.syncNow();
  assert.ok(await db.animals.get('real-cow'));
  assert.equal(await db.outbox.count(), 1);
});

function autoSyncSetup() {
  let now = 0, sequence = 0;
  const timers = new Map(), intervals = new Map();
  function events() {
    const listeners = new Map();
    return { addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      emit(type) { for (const fn of listeners.get(type) ?? []) fn(); },
      count() { return [...listeners.values()].reduce((sum, group) => sum + group.size, 0); } };
  }
  const window = events(), document = { ...events(), visibilityState: 'visible' };
  const context = setup({ window, document,
    setTimeout(fn, delay) { const id = ++sequence; timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn) { const id = ++sequence; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); } });
  return { ...context, window, document, timers, intervals,
    async tick(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a,b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].fn();
        await new Promise(setImmediate);
      }
      now = end; await new Promise(setImmediate);
    } };
}

test('saving several records quickly automatically uploads their latest values together', async () => {
  const ctx = autoSyncSetup(); const stop = ctx.sync.startAutoSync(); let requests = 0;
  try {
    ctx.api.pushBatch = async (_farm, data) => { requests++; assert.equal(data.animals[0].name, 'Latest'); assert.equal(data.animals.length, 2); return { animals: data.animals.map(row => ({ id: row.id, status: 'created' })) }; };
    await ctx.sync.enqueue('animals', { id: 'cow', name: 'First' });
    await ctx.tick(1000);
    await ctx.sync.enqueueMany([{ collection: 'animals', payload: { id: 'cow', name: 'Latest' } }, { collection: 'animals', payload: { id: 'calf' } }]);
    await ctx.tick(1499); assert.equal(requests, 0);
    await ctx.tick(1); assert.equal(requests, 1); assert.equal(await ctx.db.outbox.count(), 0);
  } finally { stop(); }
});

test('a save during a slow upload is automatically sent after that upload finishes', async () => {
  const ctx = autoSyncSetup(); const stop = ctx.sync.startAutoSync(); let release, requests = 0;
  try {
    const gate = new Promise(resolve => release = resolve);
    ctx.api.pushBatch = async (_farm, data) => { requests++; if (requests === 1) await gate; return { animals: data.animals.map(row => ({ id: row.id, status: 'updated' })) }; };
    await ctx.sync.enqueue('animals', { id: 'cow', name: 'First' });
    await ctx.tick(1500); assert.equal(requests, 1); assert.equal(ctx.stores.syncing.value, true);
    await ctx.sync.enqueue('animals', { id: 'cow', name: 'Edited during upload' });
    await ctx.tick(1500); assert.equal(requests, 1);
    release(); await new Promise(setImmediate); await ctx.tick(0);
    assert.equal(requests, 2); assert.equal(await ctx.db.outbox.count(), 0);
    assert.equal((await ctx.db.animals.get('cow')).name, 'Edited during upload');
  } finally { release?.(); stop(); }
});

test('failed automatic sync preserves pending work and reconnect immediately retries it', async () => {
  const ctx = autoSyncSetup(); const stop = ctx.sync.startAutoSync(); let requests = 0;
  try {
    ctx.api.syncState = async () => { requests++; throw new TypeError('offline'); };
    await ctx.sync.enqueue('animals', { id: 'cow' }); await ctx.tick(1500);
    assert.equal(requests, 1); assert.equal(await ctx.db.outbox.count(), 1);
    await ctx.tick(10000); assert.equal(requests, 1);
    ctx.api.syncState = async () => ({ data_version: 0, farm_name: 'A' });
    ctx.api.pushBatch = async () => ({ animals: [{ id: 'cow', status: 'created' }] });
    ctx.window.emit('online'); await ctx.tick(0);
    assert.equal(await ctx.db.outbox.count(), 0);
  } finally { stop(); }
});

test('returning to the app and the periodic timer both refresh the server data', async () => {
  const ctx = autoSyncSetup(); const stop = ctx.sync.startAutoSync(); let pulls = 0;
  try {
    ctx.api.pull = async () => { pulls++; return {}; };
    ctx.document.visibilityState = 'hidden'; ctx.document.emit('visibilitychange'); await ctx.tick(0); assert.equal(pulls, 0);
    ctx.document.visibilityState = 'visible'; ctx.document.emit('visibilitychange'); await ctx.tick(0); assert.equal(pulls, 1);
    for (const interval of ctx.intervals.values()) interval(); await ctx.tick(0); assert.equal(pulls, 2);
  } finally { stop(); }
});

test('automatic sync waits for session changes and cleanup cancels scheduled work', async () => {
  const ctx = autoSyncSetup(); const stop = ctx.sync.startAutoSync(); let uploads = 0;
  ctx.api.pushBatch = async () => { uploads++; return { animals: [{ id: 'cow', status: 'created' }] }; };
  await ctx.sync.enqueue('animals', { id: 'cow' }); ctx.stores.sessionChanging.set(true);
  await ctx.tick(1500); assert.equal(uploads, 0);
  ctx.stores.sessionChanging.set(false); await ctx.tick(0); assert.equal(uploads, 1);
  await ctx.sync.enqueue('animals', { id: 'another' }); stop();
  await ctx.tick(2000); assert.equal(uploads, 1);
  assert.equal(ctx.timers.size, 0); assert.equal(ctx.intervals.size, 0);
  assert.equal(ctx.window.count(), 0); assert.equal(ctx.document.count(), 0);
});

const agreementHelpers = () => load('agreements', { './forms': load('forms', {}), './dates': load('dates', {}) });

test('client and server use the same settlement vectors, including rounding, losses and all modalities', () => {
  const { agreementSettlement } = agreementHelpers();
  const vectors = JSON.parse(readFileSync(join(__dirname, '../../backend/apps/livestock/settlement_vectors.json'), 'utf8').replace(/^\uFEFF/, ''));
  for (const vector of vectors) {
    const result = agreementSettlement(vector);
    for (const [key, value] of Object.entries(vector.expected)) assert.equal(result[key], value, `${vector.name}:${key}`);
    if (vector.kind !== 'pasture') {
      const cents = value => BigInt(value.replace('.', ''));
      assert.equal(cents(result.owner_total) + cents(result.partner_total), cents(result.sale_value));
    }
  }
});

function draftAgreement() {
  return { id: 'agreement', farm: 'farm-a', title: 'A medias', owner_name: 'Owner', partner_name: 'Partner', external_farm: 'Other farm', kind: 'weight_gain', currency: 'NIO', owner_share: '50', start_date: '2026-09-01', end_date: '2026-09-30', status: 'active', notes: '',
    animals: [{ animal: 'cow', tag: 'NI-1', name: '', initial_weight: '180', final_weight: '280', price_per_kg: '100', final_date: '2026-09-30' }],
    expenses: [{ id: 'expense', date: '2026-09-15', concept: 'Medicines', amount: '1000', paid_by: 'owner', animal: null }] };
}

test('settlement validation normalizes comma decimals and does not modify the draft', () => {
  const { validateAgreement } = agreementHelpers(); const draft = draftAgreement(); draft.animals[0].initial_weight = '180,00';
  const settled = validateAgreement(draft, true);
  assert.equal(settled.status, 'settled'); assert.equal(settled.animals[0].initial_weight, '180.00');
  assert.equal(settled.settlement.owner_total, '23500.00'); assert.equal(draft.status, 'active');
});

test('closing validates dates, required sale data, out-of-agreement expenses and explicit losses', () => {
  const { validateAgreement } = agreementHelpers();
  let draft = draftAgreement(); draft.animals[0].final_date = null; assert.throws(() => validateAgreement(draft, true), /fecha final/);
  draft = draftAgreement(); draft.expenses[0].animal = 'other-cow'; assert.throws(() => validateAgreement(draft), /gastos/);
  draft = draftAgreement(); draft.expenses[0].date = '2026-08-30'; assert.throws(() => validateAgreement(draft), /fecha/);
  draft = draftAgreement(); draft.animals[0].final_weight = '170'; assert.throws(() => validateAgreement(draft, true), /negativo/);
  draft.accept_loss = true; assert.equal(validateAgreement(draft,true).settlement.net_gain, '-2000.00');
});

test('agreement writes require administrator and survive ordinary sync', async () => {
  const { sync, stores, db, api } = setup(); stores.currentFarm.set({ id: 'farm-a', role: 'technician' });
  await assert.rejects(sync.enqueue('agreements', draftAgreement()), /rol/); assert.equal(await db.outbox.count(), 0);
  stores.currentFarm.set({ id: 'farm-a', role: 'admin' });
  await sync.enqueue('agreements', draftAgreement());
  api.pushBatch = async (_farm, data) => { assert.equal(data.agreements[0].farm, 'farm-a'); return { agreements: [{ id: 'agreement', status: 'created' }] }; };
  api.pull = async () => ({ agreements: [{ ...draftAgreement(), title: 'Server validated' }] });
  await sync.syncNow(); assert.equal(await db.outbox.count(), 0); assert.equal((await db.agreements.get('agreement')).title, 'Server validated');
});

const saleHelpers = () => load('sales', { './agreements': agreementHelpers(), './forms': load('forms', {}), './dates': load('dates', {}) });
function draftSale() {
  return { id:'sale', farm:'farm-a', buyer:' Buyer ', buyer_phone:'', currency:'NIO', date:'2026-10-01', notes:'', lines:[{ animal:'cow', tag:'NI-1', weight_kg:'280', price_per_kg:'100', agreement:null, agreement_version:null, expenses:[] }] };
}

test('sale preview normalizes decimals and agrees with the server settlement including partial cents', () => {
  const {validateSale,allocatedExpenses}=saleHelpers(); const agreement=draftAgreement(); agreement.updated_at='2026-10-01T00:00:00Z';
  agreement.animals.push({...agreement.animals[0],animal:'cow-2',tag:'NI-2'}); agreement.expenses[0].amount='1000.01';
  const draft=draftSale(); draft.lines[0].weight_kg='280,00'; const result=validateSale(draft,[agreement]);
  assert.equal(result.total,'28000.00'); assert.equal(result.lines[0].settlement.expenses,'500.01');
  assert.equal(result.lines[0].settlement.owner_total,'23250.01'); assert.equal(result.lines[0].settlement.partner_total,'4749.99');
  assert.equal(allocatedExpenses(agreement,'cow-2')[0].amount,'500.00'); assert.equal(draft.lines[0].weight_kg,'280,00');
  assert.equal(result.lines[0].agreement_version,agreement.updated_at);
});

test('sales reject missing weights, duplicates, wrong currency and unconfirmed losses', () => {
  const {validateSale}=saleHelpers(); let draft=draftSale(); draft.lines[0].weight_kg=''; assert.throws(()=>validateSale(draft,[]));
  draft=draftSale(); draft.lines.push({...draft.lines[0]}); assert.throws(()=>validateSale(draft,[]),/repetir/);
  const agreement=draftAgreement(); agreement.updated_at='2026-10-01T00:00:00Z'; draft=draftSale(); draft.currency='USD'; assert.throws(()=>validateSale(draft,[agreement]),/moneda/);
  draft=draftSale(); draft.lines[0].weight_kg='170'; assert.throws(()=>validateSale(draft,[agreement]),/pérdidas/);
  draft.accept_loss=true; assert.equal(validateSale(draft,[agreement]).lines[0].settlement.net_gain,'-2000.00');
  draft.accept_loss='true'; assert.throws(()=>validateSale(draft,[agreement]),/pérdidas/);
});

test('sale costs belong to one animal and do not mutate original agreement expenses', () => {
  const {validateSale}=saleHelpers(); const agreement=draftAgreement(); agreement.updated_at='2026-10-01T00:00:00Z';
  const draft=draftSale(); draft.lines[0].expenses=[{concept:'Transport',amount:'500',paid_by:'partner'}];
  const result=validateSale(draft,[agreement]); assert.equal(result.lines[0].settlement.expenses,'1500.00');
  assert.equal(result.lines[0].settlement.partner_total,'4750.00'); assert.equal(agreement.expenses.length,1);
  assert.throws(()=>validateSale(draft,[]),/pagador/);
});

test('sale and payment financial records require admin and sync without losing receipt', async () => {
  const {sync,db,stores,api}=setup(); stores.currentFarm.set({id:'farm-a',role:'technician'});
  await assert.rejects(sync.enqueue('sales',draftSale()),/rol/); await assert.rejects(sync.enqueue('sale_payments',{id:'payment'}),/rol/);
  stores.currentFarm.set({id:'farm-a',role:'admin'}); await sync.enqueue('sales',draftSale());
  api.pushBatch=async(_farm,data)=>{assert.equal(data.sales[0].farm,'farm-a');return {sales:[{id:'sale',status:'created'}]};};
  api.pull=async()=>({sales:[{...draftSale(),total:'28000.00'}],animals:[{id:'cow',status:'sold'}]});
  await sync.syncNow();assert.equal(await db.outbox.count(),0);assert.equal((await db.sales.get('sale')).total,'28000.00');assert.equal((await db.animals.get('cow')).status,'sold');
});

test('correcting a financial pending replaces earlier queue entries instead of accepting an older chunk', async () => {
  const {sync,db,stores}=setup();await sync.enqueue('sales',draftSale());
  for(let i=0;i<25;i++)await sync.enqueue('weighings',{id:`w-${i}`});
  await sync.enqueue('sales',{...draftSale(),buyer:'Corrected'});
  assert.equal((await db.outbox.toArray()).filter((r)=>r.collection==='sales').length,1);
  stores.syncing.set(true);await assert.rejects(sync.enqueue('sales',{...draftSale(),buyer:'Inflight'}),/termine/);
  assert.equal((await db.sales.get('sale')).buyer,'Corrected');
});

test('a lost financial response is reconciled from the server before editing and never erases another pending', async () => {
  const {sync,db,api}=setup();await sync.enqueue('sales',draftSale());await sync.enqueue('animals',{id:'other'});
  api.financialReceipt=async()=>({record:{...draftSale(),total:'28000.00',buyer:'Authoritative'}});
  assert.equal(await sync.reviewFinancialPending('sales','sale'),true);
  assert.equal((await db.sales.get('sale')).buyer,'Authoritative');assert.equal(await db.outbox.count(),1);
  assert.equal((await db.outbox.toArray())[0].record_id,'other');
  await sync.enqueue('sale_payments',{id:'payment'});api.financialReceipt=async()=>({record:null});
  assert.equal(await sync.reviewFinancialPending('sale_payments','payment'),false);assert.equal(await db.outbox.count(),2);
});

function confirmedSale() {
  const agreement=draftAgreement();agreement.updated_at='2026-10-01T00:00:00Z';
  const sale=saleHelpers().validateSale(draftSale(),[agreement]);
  Object.assign(sale.lines[0],{kind:'weight_gain',initial_weight:'180',owner_share:'50'});
  return sale;
}
function lateExpense(overrides={}) {
  return {id:'late',farm:'farm-a',sale:'sale',animal:'cow',date:'2026-09-15',concept:'Medicine forgotten',amount:'1000',paid_by:'owner',...overrides};
}

test('later sale expense recalculates from snapshots and merging the server receipt never deducts twice',()=>{
  const {saleWithExpenses,validateSaleExpense}=saleHelpers();const sale=confirmedSale();
  const added=validateSaleExpense(lateExpense(),sale,[]);const adjusted=saleWithExpenses(sale,[added]);
  assert.equal(adjusted.lines[0].settlement.net_gain,'8000.00');assert.equal(adjusted.lines[0].settlement.expenses,'2000.00');
  assert.equal(adjusted.lines[0].settlement.owner_total,'24000.00');assert.equal(adjusted.lines[0].settlement.partner_total,'4000.00');
  const again=saleWithExpenses(adjusted,[added]);assert.deepEqual(again,adjusted);
  assert.equal(sale.lines[0].settlement.net_gain,'9000.00');assert.equal(sale.total,adjusted.total);
});

test('later sale expenses validate animals, dates, payer, exact decimals and loss acknowledgement',()=>{
  const {validateSaleExpense}=saleHelpers();const sale=confirmedSale();
  for(const bad of [{animal:'other'},{date:'2099-01-01'},{amount:'NaN'},{amount:'0'},{amount:'1.001'},{concept:' '}])assert.throws(()=>validateSaleExpense(lateExpense(bad),sale,[]));
  assert.throws(()=>validateSaleExpense(lateExpense({amount:'11000'}),sale,[]),/pérdidas/);
  const result=validateSaleExpense(lateExpense({amount:'11000',accept_loss:true}),sale,[]);assert.equal(result.amount,'11000.00');
  assert.throws(()=>validateSaleExpense(lateExpense({amount:'11000',accept_loss:'true'}),sale,[]),/pérdidas/);
});

test('later expenses preserve both payers and derive net income for own animals',()=>{
  const {saleWithExpenses}=saleHelpers();let sale=confirmedSale();
  let result=saleWithExpenses(sale,[lateExpense(),lateExpense({id:'second',paid_by:'partner',amount:'500'})]);
  assert.equal(result.lines[0].settlement.expenses,'2500.00');assert.equal(result.lines[0].settlement.partner_total,'4250.00');
  sale=saleHelpers().validateSale(draftSale(),[]);result=saleWithExpenses(sale,[lateExpense()]);
  assert.equal(result.lines[0].net_after_expenses,'27000.00');assert.equal(result.lines[0].settlement,null);
});

test('later expense sync enforces admin, survives failure and pulls adjusted sale and agreement',async()=>{
  const {sync,db,stores,api}=setup();stores.currentFarm.set({id:'farm-a',role:'operator'});
  await assert.rejects(sync.enqueue('sale_expenses',lateExpense()),/rol/);stores.currentFarm.set({id:'farm-a',role:'admin'});
  await sync.enqueue('sale_expenses',lateExpense());api.pushBatch=async()=>{throw new TypeError('network');};
  await sync.syncNow();assert.equal(await db.outbox.count(),1);
  api.pushBatch=async()=>({sale_expenses:[{id:'late',status:'created'}]});
  api.pull=async()=>({sale_expenses:[lateExpense()],sales:[saleHelpers().saleWithExpenses(confirmedSale(),[lateExpense()])],agreements:[{...draftAgreement(),settlement:{expenses:'2000.00'}}]});
  await sync.syncNow();assert.equal(await db.outbox.count(),0);assert.equal((await db.sales.get('sale')).lines[0].settlement.expenses,'2000.00');
  assert.equal((await db.agreements.get('agreement')).settlement.expenses,'2000.00');
});

test('farm daily milk replaces individual totals for the same day, including zero, without fake shifts',()=>{
  const {milkDayTotals}=load('reports',{'./db':{db:{}},'./dates':load('dates',{})});
  const rows=milkDayTotals([{id:'m1',animal:'cow',date:'2026-10-01',shift:'AM',liters:'10.10'},{id:'m2',animal:'cow',date:'2026-10-01',shift:'PM',liters:'5.20'},{id:'m3',animal:'cow',date:'2026-10-02',shift:'AM',liters:'12'}],
    [{id:'daily',farm:'farm-a',date:'2026-10-01',liters:'100.25',notes:''}]);
  assert.equal(rows.find(r=>r.date==='2026-10-01').total,100.25);assert.equal(rows.find(r=>r.date==='2026-10-01').am,null);
  assert.equal(rows.find(r=>r.date==='2026-10-01').hasIndividual,true);assert.equal(rows.find(r=>r.date==='2026-10-02').total,12);
  const zero=milkDayTotals([{animal:'cow',date:'2026-10-01',shift:'AM',liters:'10'}],[{id:'zero',date:'2026-10-01',liters:'0'}]);
  assert.equal(zero[0].total,0);assert.equal(zero[0].source,'daily');
});

test('daily milk report chooses one pending total while another device canonical id is being merged',()=>{
  const {milkDayTotals}=load('reports',{'./db':{db:{}},'./dates':load('dates',{})});
  const rows=milkDayTotals([],[{id:'server',date:'2026-10-01',liters:'100',updated_at:'2026-10-16T10:00:00Z'},{id:'pending',date:'2026-10-01',liters:'125.50',updated_at:'2026-10-15T10:00:00Z'}],new Set(['pending']));
  assert.equal(rows.length,1);assert.equal(rows[0].total,125.5);
});

test('daily milk individual fallback adds exact cents',()=>{
  const {milkDayTotals}=load('reports',{'./db':{db:{}},'./dates':load('dates',{})});
  const rows=milkDayTotals([{date:'2026-10-01',shift:'AM',liters:'0.10'},{date:'2026-10-01',shift:'AM',liters:'0.20'}],[]);
  assert.equal(rows[0].total,0.3);assert.equal(rows[0].am,0.3);
});

test('operator daily milk persists offline and server id merge keeps a newer pending correction',async()=>{
  const {sync,db,stores,api}=setup();stores.currentFarm.set({id:'farm-a',role:'operator'});
  await sync.enqueue('daily_milk',{id:'local',date:'2026-10-01',liters:'100.00',notes:''});
  api.pushBatch=async(_farm,data)=>{assert.equal(data.daily_milk[0].farm,'farm-a');await sync.enqueue('daily_milk',{id:'local',date:'2026-10-01',liters:'125.00',notes:'Correction'});return {daily_milk:[{id:'local',status:'updated',merged_into:'canonical'}]};};
  await sync.syncNow();assert.equal(await db.outbox.count(),1);assert.equal((await db.daily_milk.get('local')).liters,'125.00');
});

test('sale reference shows the confirmed farm sequence and hides internal UUIDs until confirmed',()=>{
  const {saleReference}=saleHelpers();
  assert.equal(saleReference({number:1}),'V-000001');assert.equal(saleReference({number:1234567}),'V-1234567');
  assert.equal(saleReference({id:'8b82896c-968f-4fbf-9529-889ebab3e20b'}),'Pendiente de numeración');
  assert.equal(saleReference({number:null}),'Pendiente de numeración');
});
function calvingHelpers(){return load('calvings',{'./forms':load('forms',{})});}
function motherForCalving(){return {id:'mother',farm:'farm-a',sex:'H',category:'cow_dry',status:'active',tag:'M-1',name:'Madre',birth_date:'2020-01-01',updated_at:'2026-10-01T10:00:00Z'};}
function calvingDraft(){return {id:'calving',farm:'farm-a',mother:'mother',date:'2026-10-16',delivery:'normal',maternal_status:'cow_nursing',mother_version:motherForCalving().updated_at,notes:' ',calves:[{mode:'new',animal:'new-calf',tag:'C-1',name:'Nueva',sex:'H',weight_kg:'30,25'}],location:{change_mother_lot:false,mother_lot:null,change_mother_paddock:false,mother_paddock:null,calf_lot:null,calf_paddock:null,calf_owner:null}};}

test('calving normalizes birth weights without mutating the draft and supports twins stillborn and provisional calves',()=>{
 const input=calvingDraft();input.calves.push({mode:'stillborn',animal:'ignored',sex:'unknown',name:'Gemelo',weight_kg:null});input.calves[0].tag='';
 const data=calvingHelpers().validateCalving(input,motherForCalving(),[],'2026-10-17');assert.equal(data.calves[0].weight_kg,'30.25');assert.equal(input.calves[0].weight_kg,'30,25');assert.equal(data.calves[0].tag,'');assert.equal(data.calves[1].animal,null);assert.equal(data.notes,'');
});
test('already registered calf can be linked and incompatible birth mother or duplicate calf is rejected',()=>{
 const calf={id:'existing',farm:'farm-a',sex:'M',tag:'C-2',mother:'mother',birth_date:'2026-10-16'};const input=calvingDraft();input.calves=[{mode:'existing',animal:'existing',weight_kg:null,tag:'ignored'}];
 const validate=(animals=[calf])=>calvingHelpers().validateCalving(input,motherForCalving(),animals,'2026-10-17');assert.equal(validate().calves[0].tag,undefined);
 for(const patch of [{farm:'other'},{mother:'other'},{birth_date:'2026-10-15'},{birth_record:'another'}])assert.throws(()=>validate([{...calf,...patch}]));
 input.calves.push({...input.calves[0]});assert.throws(()=>validate(),/una sola vez/);
});
test('calving rejects stale mothers future dates duplicate tags missing sex and backwards paddock changes',()=>{
 const validate=(input,mother=motherForCalving(),animals=[])=>calvingHelpers().validateCalving(input,mother,animals,'2026-10-17');
 for(const patch of [{mother_version:'old'},{date:'2099-01-01'},{date:'2020-01-01'},{calves:[]},{maternal_status:'bull'}])assert.throws(()=>validate({...calvingDraft(),...patch}));
 const input=calvingDraft();assert.throws(()=>validate(input,motherForCalving(),[{id:'taken',farm:'farm-a',tag:'c-1'}]),/arete/);
 input.calves[0].sex='unknown';assert.throws(()=>validate(input));
 input.calves[0].sex='H';input.location.change_mother_paddock=true;input.location.mother_paddock='target';assert.throws(()=>validate(input,{...motherForCalving(),paddock:'other',paddock_since:'2026-10-17'}),/anterior/);
});
test('offline calving is one pending operation and creates no fake animals before confirmation',async()=>{
 const {sync,db,api,stores}=setup();stores.currentFarm.set({id:'farm-a',role:'technician'});await sync.enqueue('calvings',calvingDraft());assert.equal(await db.animals.count(),0);assert.equal(await db.outbox.count(),1);
 api.pushBatch=async()=>{throw new TypeError('network');};await sync.syncNow();assert.equal(await db.outbox.count(),1);
 api.pushBatch=async(_farm,data)=>{assert.equal(data.calvings.length,1);return {calvings:[{id:'calving',status:'created'}]};};
 api.pull=async()=>({calvings:[{...calvingDraft(),result:{event:'event',calves:[]}}],animals:[{...motherForCalving(),category:'cow_nursing'},{id:'new-calf',farm:'farm-a',mother:'mother',birth_record:'calving'}]});
 await sync.syncNow();assert.equal(await db.outbox.count(),0);assert.equal((await db.animals.get('new-calf')).birth_record,'calving');assert.equal((await db.animals.get('mother')).category,'cow_nursing');
});
test('lost calving response is recovered before correction or discard and technician access is scoped',async()=>{
 const {sync,db,api,stores}=setup();stores.currentFarm.set({id:'farm-a',role:'operator'});await assert.rejects(sync.enqueue('calvings',calvingDraft()),/rol/);
 stores.currentFarm.set({id:'farm-a',role:'technician'});await sync.enqueue('calvings',calvingDraft());api.financialReceipt=async()=>({record:{...calvingDraft(),result:{event:'event'}}});
 assert.equal(await sync.reviewFinancialPending('calvings','calving',true),true);assert.equal(await db.outbox.count(),0);assert.equal((await db.calvings.get('calving')).result.event,'event');
 await sync.enqueue('calvings',{...calvingDraft(),id:'unconfirmed'});api.financialReceipt=async()=>{throw new TypeError('network');};await assert.rejects(sync.reviewFinancialPending('calvings','unconfirmed',true));assert.equal(await db.outbox.count(),1);
 api.financialReceipt=async()=>({record:null});assert.equal(await sync.reviewFinancialPending('calvings','unconfirmed',true),false);assert.equal(await db.calvings.get('unconfirmed'),undefined);assert.ok(await db.calvings.get('calving'));
});
