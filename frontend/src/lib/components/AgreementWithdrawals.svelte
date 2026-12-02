<script lang="ts">
	import { onMount } from 'svelte';
	import { liveQuery } from 'dexie';
	import { Plus, Trash2, Search } from 'lucide-svelte';
	import { db, type AgreementWithdrawal, type Animal, type AnimalAgreement, type Paddock, type PasturePayment, type OutboxRecord } from '$lib/db';
	import { animalInStay, moneyLabel, decimal, units } from '$lib/agreements';
	import { currentFarm, withdrawalFormOpen } from '$lib/stores';
	import { enqueueMany, reviewFinancialPending, reviewWithdrawalBatch, syncNow } from '$lib/sync';
	import { pull } from '$lib/api';
	import { farmDate } from '$lib/dates';
	import { errorMessage } from '$lib/forms';
	import { validateWithdrawalBatch, withdrawalPreview } from '$lib/withdrawals';
	import { paymentAnimals } from '$lib/pasture';
	import RentStatement from './RentStatement.svelte';
	import Notice from './Notice.svelte';
	let { agreement, pendingAgreement=false }: {agreement:AnimalAgreement;pendingAgreement?:boolean}=$props();
	let animals=$state<Animal[]>([]), paddocks=$state<Paddock[]>([]), payments=$state<PasturePayment[]>([]), records=$state<AgreementWithdrawal[]>([]), outbox=$state<OutboxRecord[]>([]);
	let show=$state(false), saving=$state(false), loading=$state(true), error=$state(''), message=$state('');
	let rows=$state<AgreementWithdrawal[]>([]), originalPending=$state<AgreementWithdrawal[]>([]);
	let common=$state({date:farmDate(),destination:'',reason:'Regreso a mi finca',notes:''});
	let batchId=$state(''), choice=$state(''), query=$state(''), commonRate=$state(''), acceptLoss=$state(false);
	const pendingIds=$derived(new Set(outbox.map((r)=>r.record_id)));
	const confirmedPayments=$derived(payments.filter((r)=>!pendingIds.has(r.id)));
	const history=$derived.by(()=>{
		const merged=new Map(records.map((r)=>[r.id,r]));
		for(const record of agreement.withdrawals??[])if((record.updated_at??'')>=(merged.get(record.id)?.updated_at??''))merged.set(record.id,record);
		return [...merged.values()].sort((a,b)=>b.date.localeCompare(a.date));
	});
	const historyGroups=$derived.by(()=>{
		const groups=new Map<string,AgreementWithdrawal[]>();
		for(const record of history){const key=record.batch_id??record.id;groups.set(key,[...groups.get(key)??[],record]);}
		return [...groups.values()];
	});
	const available=$derived(agreement.animals.filter((r)=>animalInStay(agreement,r.animal)&&animals.some((a)=>a.id===r.animal&&a.status==='active')&&!rows.some((w)=>w.animal===r.animal)&&!history.some((w)=>w.animal===r.animal&&!originalPending.some((old)=>old.id===w.id))));
	const options=$derived(available.filter((row)=>`${row.tag} ${row.name}`.toLowerCase().includes(query.trim().toLowerCase())));
	const previews=$derived(rows.map((row)=>{
		try{return {id:row.id,...withdrawalPreview({...$state.snapshot(row),...$state.snapshot(common)},$state.snapshot(agreement),$state.snapshot(confirmedPayments)),error:''};}
		catch(cause){return {id:row.id,rent:null,settlement:null,error:errorMessage(cause,agreement.kind==='pasture'?'Completá la mensualidad.':'Completá el peso y el precio por kg.')};}
	}));
	const losses=$derived(previews.filter((p)=>Number(p.settlement?.net_gain??0)<0));
	function cents(value:string|undefined):bigint{return value?.startsWith('-')?-units(value.slice(1),0n,10n**30n):units(value??'0',0n,10n**30n);}
	const totals=$derived.by(()=>{
		let paid=0n,due=0n,credit=0n,owner=0n,partner=0n;
		for(const preview of previews){if(preview.rent){paid+=cents(preview.rent.paid);const balance=cents(preview.rent.balance);if(balance>0n)due+=balance;else credit-=balance;}if(preview.settlement){owner+=cents(preview.settlement.owner_total);partner+=cents(preview.settlement.partner_total);}}
		return {paid:decimal(paid),due:decimal(due),credit:decimal(credit),owner:decimal(owner),partner:decimal(partner)};
	});
	let signature='';
	$effect(()=>{const next=JSON.stringify([common.date,rows.map((r)=>[r.animal,r.final_weight,r.price_per_kg,r.monthly_rate]),agreement.updated_at]);if(next!==signature){acceptLoss=false;signature=next;}});
	$effect(()=>{withdrawalFormOpen.set(show);return()=>withdrawalFormOpen.set(false);});
	onMount(()=>{
		const subscription=liveQuery(async()=>({animals:await db.animals.where('farm').equals(agreement.farm).toArray(),paddocks:await db.paddocks.where('farm').equals(agreement.farm).toArray(),payments:await db.pasture_payments.where('agreement').equals(agreement.id).toArray(),records:await db.agreement_withdrawals.where('agreement').equals(agreement.id).toArray(),outbox:await db.outbox.toArray()})).subscribe({next(data){animals=data.animals;paddocks=data.paddocks;payments=data.payments;records=data.records;outbox=data.outbox;loading=false;},error(){error='No se pudo leer el historial de retiros.';loading=false;}});
		return()=>subscription.unsubscribe();
	});
	function start(){rows=[];originalPending=[];batchId=crypto.randomUUID();common={date:farmDate(),destination:'',reason:'Regreso a mi finca',notes:''};choice='';query='';commonRate='';acceptLoss=false;error='';message='';show=true;}
	function cancel(){show=false;rows=[];originalPending=[];}
	function add(animalId:string){
		const member=available.find((r)=>r.animal===animalId),animal=animals.find((r)=>r.id===animalId);
		if(!member||!animal)return;
		const rate=commonRate||[...confirmedPayments].filter((p)=>paymentAnimals(p).includes(animalId)).sort((a,b)=>b.period.localeCompare(a.period))[0]?.price_per_animal||null;
		rows.push({id:crypto.randomUUID(),farm:agreement.farm,agreement:agreement.id,animal:animalId,...common,animal_version:animal.updated_at,agreement_version:agreement.updated_at??'',final_weight:null,price_per_kg:null,monthly_rate:agreement.kind==='pasture'?rate:null});
		choice='';error='';
	}
	function addAll(){for(const id of available.map((r)=>r.animal))add(id);}
	function updateReferences(){for(const row of rows){row.animal_version=animals.find((a)=>a.id===row.animal)?.updated_at??'';row.agreement_version=agreement.updated_at??'';}acceptLoss=false;error='';}
	async function confirmed(group:AgreementWithdrawal[],discard=false){return group[0].batch_id ? reviewWithdrawalBatch(group[0].batch_id,group.map((r)=>r.id),discard):reviewFinancialPending('agreement_withdrawals',group[0].id,discard);}
	async function review(group:AgreementWithdrawal[]){
		if(saving)return;saving=true;error='';message='';
		try{
			if(await confirmed(group)){show=false;message='La lista ya estaba confirmada. Se recuperaron sus comprobantes.';await syncNow();return;}
			const data=await pull(agreement.farm);
			await db.transaction('rw',[db.animals,db.agreements,db.paddocks,db.pasture_payments,db.outbox],async()=>{
				if($currentFarm?.id!==agreement.farm)throw new Error('La finca cambió.');
				const pending=await db.outbox.toArray();
				for(const table of ['animals','agreements','paddocks','pasture_payments'] as const){const ids=new Set(pending.filter((r)=>r.collection===table).map((r)=>r.record_id));await db.table(table).bulkPut(((data[table]??[]) as {id:string}[]).filter((r)=>!ids.has(r.id)));}
			});
			const latest=await db.agreements.get(agreement.id);const freshAnimals=await db.animals.where('farm').equals(agreement.farm).toArray();
			originalPending=$state.snapshot(group);rows=group.map((r)=>({...$state.snapshot(r),animal_version:freshAnimals.find((a)=>a.id===r.animal)?.updated_at??'',agreement_version:latest?.updated_at??''}));
			const first=group[0];common={date:first.date,destination:first.destination,reason:first.reason,notes:first.notes};batchId=first.batch_id??crypto.randomUUID();choice='';query='';error='';show=true;
		}catch(cause){error=errorMessage(cause);}finally{saving=false;}
	}
	async function save(event:SubmitEvent){
		event.preventDefault();if(saving||pendingAgreement||$currentFarm?.role!=='admin')return;saving=true;error='';message='';
		try{
			if(originalPending.length&&await confirmed($state.snapshot(originalPending))){show=false;message='La lista ya fue confirmada y se conservaron todos sus retiros.';await syncNow();return;}
			const pending=await db.outbox.toArray(),selected=new Set(rows.map((r)=>r.animal));
			if(pending.some((r)=>(r.collection==='animals'&&selected.has(r.record_id))||(r.collection==='agreements'&&r.record_id===agreement.id)||(r.collection==='pasture_payments'&&r.payload.agreement===agreement.id)))throw new Error('Sincronizá los cambios del hato, acuerdo y mensualidades antes de confirmar esta lista.');
			if(!paddocks.some((p)=>p.id===common.destination))throw new Error('Elegí el potrero de regreso en tu finca.');
			const inputs=$state.snapshot(rows).map((r)=>({...r,...$state.snapshot(common),accept_loss:acceptLoss}));
			const data=validateWithdrawalBatch(inputs,$state.snapshot(agreement),$state.snapshot(animals),$state.snapshot(confirmedPayments),farmDate(),batchId);
			await enqueueMany(data.map((record)=>({collection:'agreement_withdrawals',payload:{...record}})),originalPending.map((r)=>r.id));
			cancel();message=`Lista de ${data.length} animales guardada. El retiro y el regreso se confirmarán juntos al sincronizar.`;
		}catch(cause){error=errorMessage(cause);}finally{saving=false;}
	}
	async function discard(){saving=true;error='';try{const done=await confirmed($state.snapshot(originalPending),true);show=false;message=done?'Se conservó la lista ya confirmada.':'Se descartó la lista sin confirmar.';}catch(cause){error=errorMessage(cause);}finally{saving=false;}}
</script>

<section id="retiros" class="panel p-5 sm:p-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div><h2 class="section-title">Retiros y regreso a tu finca</h2><p class="field-help mt-2 max-w-2xl">Agregá los animales a una lista, revisá sus cuentas y confirmá el regreso de todos juntos.</p></div>
		<button class="action-button" type="button" onclick={start} disabled={show||loading||saving||pendingAgreement||!available.length}>Preparar retiro</button>
	</div>
	<div class="mt-4"><Notice tone="error" message={error}/><Notice tone="success" message={message}/></div>
	{#if show}
	<form onsubmit={save} class="mt-5 flex flex-col gap-6">
		<fieldset disabled={saving} class="flex min-w-0 flex-col gap-6">
			<div class="form-section flex flex-col gap-4">
				<h3 class="font-semibold">Datos del regreso</h3>
				<div class="form-grid"><label class="field-label">Fecha de salida<input class="field" type="date" bind:value={common.date} min={agreement.start_date} max={farmDate()} required/></label><label class="field-label">Potrero de regreso en {$currentFarm?.name}<select class="field" bind:value={common.destination} required><option value="">Elegir potrero</option>{#each paddocks as paddock}<option value={paddock.id}>{paddock.name}</option>{/each}</select></label></div>
				<details><summary class="cursor-pointer text-sm font-semibold">Motivo y observaciones</summary><div class="form-grid mt-3"><label class="field-label">Motivo<input class="field" bind:value={common.reason} maxlength="200"/></label><label class="field-label">Observaciones<input class="field" bind:value={common.notes} maxlength="500"/></label></div></details>
			</div>
			<div class="flex flex-col gap-3">
				<h3 class="font-semibold">Agregar animales a la lista</h3>
				<div class="grid gap-3 sm:grid-cols-2"><label class="field-label">Buscar por arete o nombre<span class="relative"><Search class="absolute left-3 top-4 h-4 w-4"/><input class="field pl-10" type="search" bind:value={query} oninput={()=>choice=''} onkeydown={(event)=>{if(event.key==='Enter'){event.preventDefault();if(options.length===1)add(options[0].animal);}}} placeholder="Buscar un animal…"/></span></label><label class="field-label">Animal disponible<select class="field" bind:value={choice}><option value="">Elegir animal</option>{#each options as row}<option value={row.animal}>{row.tag} · {row.name||'Sin nombre'}</option>{/each}</select></label></div>
				<div class="flex flex-wrap gap-2"><button type="button" class="quiet-button" disabled={!choice} onclick={()=>add(choice)}><Plus class="h-4 w-4"/>Agregar a la lista</button><button type="button" class="quiet-button" disabled={!available.length} onclick={addAll}>Agregar todos los disponibles ({available.length})</button></div>
			</div>
			{#if rows.length}
			<div class="flex min-w-0 flex-col gap-3">
				<div class="flex flex-wrap items-center justify-between gap-3"><h3 class="section-title">Lista de retiro <span class="text-base">({rows.length})</span></h3>{#if agreement.kind==='pasture'}<div class="flex flex-wrap items-end gap-2"><label class="field-label text-xs">Mensualidad para aplicar a todos<input class="field max-w-40" inputmode="decimal" bind:value={commonRate} placeholder="Ej. 300.00"/></label><button type="button" class="quiet-button" disabled={!commonRate} onclick={()=>{for(const row of rows)row.monthly_rate=commonRate;}}>Aplicar</button></div>{/if}</div>
				<div class="divide-y rounded-xl border">
				{#each rows as row,index (row.id)}
					{@const member=agreement.animals.find((r)=>r.animal===row.animal)}
					{@const preview=previews.find((r)=>r.id===row.id)}
					<article class="flex min-w-0 flex-col gap-3 p-4">
						<div class="flex items-start justify-between gap-3"><div class="min-w-0"><strong class="block break-words">{member?.tag} · {member?.name||'Sin nombre'}</strong><p class="field-help">Entrada: {agreement.start_date}</p></div><button type="button" class="quiet-button shrink-0 p-2" aria-label="Quitar {member?.tag} de la lista" onclick={()=>rows=rows.filter((r)=>r.id!==row.id)}><Trash2 class="h-4 w-4"/></button></div>
						<div class="grid gap-3 sm:grid-cols-2">
							{#if agreement.kind==='pasture'}<label class="field-label">Mensualidad ({agreement.currency})<input class="field" inputmode="decimal" bind:value={rows[index].monthly_rate} required/></label><label class="field-label">Peso de salida (kg) · Opcional<input class="field" inputmode="decimal" bind:value={rows[index].final_weight}/></label>
							{:else}<label class="field-label">Peso de salida (kg)<input class="field" inputmode="decimal" bind:value={rows[index].final_weight} required/></label><label class="field-label">Precio por kg ({agreement.currency})<input class="field" inputmode="decimal" bind:value={rows[index].price_per_kg} required/></label>{/if}
						</div>
						{#if preview?.rent}<div class="flex flex-wrap gap-x-6 gap-y-2 text-sm"><span>Pagado: <strong>{moneyLabel(preview.rent.paid,agreement.currency)}</strong></span><span>Saldo al retiro: <strong>{moneyLabel(preview.rent.balance,agreement.currency)}</strong></span></div><details><summary class="cursor-pointer text-sm font-semibold">Ver ciclos, días y pagos de este animal</summary><div class="mt-3"><RentStatement statement={preview.rent} currency={agreement.currency}/></div></details>
						{:else if preview?.settlement}<div class="flex flex-wrap gap-x-6 gap-y-2 text-sm"><span>Propietario: <strong>{moneyLabel(preview.settlement.owner_total,agreement.currency)}</strong></span><span>Responsable: <strong>{moneyLabel(preview.settlement.partner_total,agreement.currency)}</strong></span><span>Gastos: {moneyLabel(preview.settlement.expenses,agreement.currency)}</span></div>{#if Number(preview.settlement.net_gain??0)<0}<p class="text-sm font-semibold text-destructive">Este animal tiene una liquidación con pérdida.</p>{/if}
						{:else}<p class="field-help">{preview?.error}</p>{/if}
					</article>
				{/each}
				</div>
			</div>
			{:else}<p class="empty-state">Todavía no agregaste animales. Elegí uno y pulsá «Agregar a la lista».</p>{/if}
			{#if rows.length}<div class="form-section flex flex-col gap-3"><h3 class="font-semibold">Confirmar el regreso de {rows.length} {rows.length===1?'animal':'animales'}</h3><p class="field-help">Salida el {common.date} hacia {paddocks.find((p)=>p.id===common.destination)?.name??'el potrero que elijas'}. Se conserva el historial de cada animal.</p>
				{#if agreement.kind==='pasture'}<div class="flex flex-wrap gap-x-8 gap-y-3"><p class="text-sm">Pagado anteriormente<br/><strong class="text-xl">{moneyLabel(totals.paid,agreement.currency)}</strong></p><p class="text-sm">Pendiente de alquiler<br/><strong class="text-xl">{moneyLabel(totals.due,agreement.currency)}</strong></p>{#if Number(totals.credit)>0}<p class="text-sm">Diferencias a favor para revisar<br/><strong>{moneyLabel(totals.credit,agreement.currency)}</strong></p>{/if}</div>
				{:else}<p class="text-sm">Corresponde al propietario: <strong>{moneyLabel(totals.owner,agreement.currency)}</strong> · Al responsable: <strong>{moneyLabel(totals.partner,agreement.currency)}</strong></p>{/if}
				{#if losses.length}<label class="flex items-start gap-3 text-sm"><input type="checkbox" bind:checked={acceptLoss}/>Confirmo el reparto de las pérdidas de los {losses.length} animales indicados.</label>{/if}
				<p class="field-help">Esta confirmación registra retiros, liquidaciones y el traslado del grupo. Los pagos realizados se registran por separado.</p>
			</div>{/if}
		</fieldset>
		{#if error}<div class="flex flex-wrap items-center gap-3"><Notice tone="error" message={error}/><button type="button" class="quiet-button" disabled={saving} onclick={updateReferences}>Actualizar datos de la lista</button></div>{/if}
		<div class="form-actions"><button class="action-button" disabled={saving||!rows.length||previews.some((p)=>p.error)||!!losses.length&&!acceptLoss}>{saving?'Guardando lista…':`Confirmar retiro de ${rows.length} ${rows.length===1?'animal':'animales'}`}</button><button type="button" class="quiet-button" disabled={saving} onclick={cancel}>Cancelar</button>{#if originalPending.length}<button type="button" class="quiet-button" disabled={saving} onclick={discard}>Descartar lista sin confirmar</button>{/if}</div>
	</form>
	{/if}
	<div class="mt-6 divide-y">{#each historyGroups as group}
		<article class="flex flex-col gap-3 py-4">
			<div class="flex flex-wrap justify-between gap-3"><h3 class="font-semibold">Salida {group[0].date} · {group.length} {group.length===1?'animal':'animales'}</h3><span class="status-pill">{group.some((r)=>pendingIds.has(r.id))?'Lista pendiente de confirmación':'Retiro confirmado'}</span></div>
			<p class="field-help break-words">{group.map((record)=>agreement.animals.find((r)=>r.animal===record.animal)?.tag??'Animal').join(', ')}</p>
			{#if group[0].result}<p class="field-help">{group[0].result.external_farm} → {group[0].result.destination_farm} / {group[0].result.destination_paddock}</p>{/if}
			<details><summary class="cursor-pointer text-sm font-semibold">Ver historial y cuentas por animal</summary><div class="mt-3 divide-y">{#each group as record}<div class="flex flex-col gap-3 py-3"><strong>{agreement.animals.find((r)=>r.animal===record.animal)?.tag}</strong>{#if record.result}<p class="field-help">Entrega {record.result.entry_date} · {record.result.stay_days} días transcurridos · {record.reason}</p>{/if}{#if record.rent_statement}<RentStatement statement={record.rent_statement} currency={agreement.currency}/><a class="quiet-button self-start" href="#mensualidades">Registrar un pago ya realizado</a>{/if}{#if record.result?.settlement}<p class="notice">Propietario: {moneyLabel(record.result.settlement.owner_total,agreement.currency)} · Responsable: {moneyLabel(record.result.settlement.partner_total,agreement.currency)}</p>{/if}</div>{/each}</div></details>
			{#if group.some((r)=>pendingIds.has(r.id))}<button class="quiet-button self-start" type="button" disabled={saving} onclick={()=>review(group)}>Revisar lista pendiente</button>{/if}
		</article>
	{:else}<p class="empty-state">{loading?'Cargando retiros…':'Las listas confirmadas aparecerán aquí con el historial de cada animal.'}</p>{/each}</div>
</section>
