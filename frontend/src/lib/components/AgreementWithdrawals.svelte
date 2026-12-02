<script lang="ts">
	import { onMount } from 'svelte';
	import { liveQuery } from 'dexie';
	import { db, type AgreementWithdrawal, type Animal, type AnimalAgreement, type Paddock, type PasturePayment, type OutboxRecord } from '$lib/db';
	import { animalInStay, moneyLabel } from '$lib/agreements';
	import { currentFarm } from '$lib/stores';
	import { enqueue, reviewFinancialPending, syncNow } from '$lib/sync';
	import { pull } from '$lib/api';
	import { farmDate } from '$lib/dates';
	import { errorMessage } from '$lib/forms';
	import { validateWithdrawal, withdrawalPreview } from '$lib/withdrawals';
	import { paymentAnimals } from '$lib/pasture';
	import RentStatement from './RentStatement.svelte';
	import Notice from './Notice.svelte';
	let { agreement, pendingAgreement=false }: {agreement:AnimalAgreement;pendingAgreement?:boolean}=$props();
	let animals=$state<Animal[]>([]), paddocks=$state<Paddock[]>([]), payments=$state<PasturePayment[]>([]), records=$state<AgreementWithdrawal[]>([]), outbox=$state<OutboxRecord[]>([]);
	let show=$state(false), saving=$state(false), loading=$state(true), editing=$state(false), error=$state(''), message=$state('');
	let draft=$state<AgreementWithdrawal>({id:'',farm:'',agreement:'',animal:'',date:farmDate(),reason:'',destination:'',notes:'',animal_version:'',agreement_version:'',final_weight:null,price_per_kg:null,monthly_rate:null});
	const pendingIds=$derived(new Set(outbox.map((r)=>r.record_id)));
	const confirmedPayments=$derived(payments.filter((r)=>!pendingIds.has(r.id)));
	const history=$derived.by(()=>{
		const merged=new Map(records.map((r)=>[r.id,r]));
		for(const record of agreement.withdrawals??[]) if((record.updated_at??'')>=(merged.get(record.id)?.updated_at??'')) merged.set(record.id,record);
		return [...merged.values()].sort((a,b)=>b.date.localeCompare(a.date));
	});
	const available=$derived(agreement.animals.filter((r)=>animalInStay(agreement,r.animal) && animals.some((a)=>a.id===r.animal&&a.status==='active') && !history.some((w)=>w.animal===r.animal && w.id!==draft.id)));
	const preview=$derived.by(()=>{try{return withdrawalPreview($state.snapshot(draft),$state.snapshot(agreement),$state.snapshot(confirmedPayments));}catch{return null;}});
	const selectedAnimal=$derived(animals.find((r)=>r.id===draft.animal));
	$effect(()=>{const signature=JSON.stringify([draft.animal,draft.date,draft.final_weight,draft.price_per_kg,agreement.updated_at]);if(signature!==lastSignature){draft.accept_loss=false;lastSignature=signature;}});
	let lastSignature='';
	onMount(()=>{
		const subscription=liveQuery(async()=>({animals:await db.animals.where('farm').equals(agreement.farm).toArray(),paddocks:await db.paddocks.where('farm').equals(agreement.farm).toArray(),payments:await db.pasture_payments.where('agreement').equals(agreement.id).toArray(),records:await db.agreement_withdrawals.where('agreement').equals(agreement.id).toArray(),outbox:await db.outbox.toArray()})).subscribe({next(data){animals=data.animals;paddocks=data.paddocks;payments=data.payments;records=data.records;outbox=data.outbox;loading=false;},error(){error='No se pudo leer el historial de retiros.';loading=false;}});
		return ()=>subscription.unsubscribe();
	});
	function chooseAnimal(){
		const animal=animals.find((r)=>r.id===draft.animal);
		draft.animal_version=animal?.updated_at??'';
		draft.agreement_version=agreement.updated_at??'';
		draft.final_weight=null;draft.price_per_kg=null;
		draft.monthly_rate=agreement.kind==='pasture' ? [...confirmedPayments].filter((p)=>paymentAnimals(p).includes(draft.animal)).sort((a,b)=>b.period.localeCompare(a.period))[0]?.price_per_animal??null : null;
	}
	function start(){
		draft={id:crypto.randomUUID(),farm:agreement.farm,agreement:agreement.id,animal:available[0]?.animal??'',date:farmDate(),reason:'Regreso a mi finca',destination:'',notes:'',animal_version:'',agreement_version:agreement.updated_at??'',final_weight:null,price_per_kg:null,monthly_rate:null};
		chooseAnimal();error='';message='';editing=false;show=true;
	}
	async function review(record:AgreementWithdrawal){
		if(saving)return;saving=true;error='';message='';
		try{
			if(await reviewFinancialPending('agreement_withdrawals',record.id)){show=false;message='El retiro ya estaba confirmado. Se recuperó su comprobante.';await syncNow();return;}
			const data=await pull(agreement.farm);
			await db.transaction('rw',[db.animals,db.agreements,db.paddocks,db.pasture_payments,db.outbox],async()=>{
				if($currentFarm?.id!==agreement.farm)throw new Error('La finca cambió.');
				const pending=await db.outbox.toArray();
				for(const table of ['animals','agreements','paddocks','pasture_payments'] as const){const ids=new Set(pending.filter((r)=>r.collection===table).map((r)=>r.record_id));await db.table(table).bulkPut(((data[table]??[]) as {id:string}[]).filter((r)=>!ids.has(r.id)));}
			});
			const animal=await db.animals.get(record.animal), latest=await db.agreements.get(record.agreement);
			draft={...$state.snapshot(record),animal_version:animal?.updated_at??'',agreement_version:latest?.updated_at??''};editing=true;show=true;
		}catch(cause){error=errorMessage(cause);}finally{saving=false;}
	}
	async function save(event:SubmitEvent){
		event.preventDefault();if(saving || pendingAgreement || $currentFarm?.role!=='admin')return;saving=true;error='';message='';
		try{
			if(editing && await reviewFinancialPending('agreement_withdrawals',draft.id)){show=false;message='El retiro ya fue confirmado. Se conservó su comprobante.';return;}
			const pending=await db.outbox.toArray();
			if(pending.some((r)=>(r.collection==='animals'&&r.record_id===draft.animal)||(r.collection==='agreements'&&r.record_id===agreement.id)||(r.collection==='pasture_payments'&&r.payload.agreement===agreement.id)))throw new Error('Sincronizá los cambios del animal, acuerdo y mensualidades antes de confirmar el retiro.');
			if(!paddocks.some((p)=>p.id===draft.destination))throw new Error('Elegí un potrero de tu finca.');
			const data=validateWithdrawal($state.snapshot(draft),$state.snapshot(agreement),selectedAnimal ? $state.snapshot(selectedAnimal):undefined,$state.snapshot(confirmedPayments),farmDate());
			await enqueue('agreement_withdrawals',{...data});show=false;message='Retiro guardado. El regreso y la liquidación se confirman al sincronizar.';
		}catch(cause){error=errorMessage(cause);}finally{saving=false;}
	}
	async function discard(){saving=true;error='';try{const confirmed=await reviewFinancialPending('agreement_withdrawals',draft.id,true);show=false;message=confirmed?'Se conservó el retiro ya confirmado.':'Se descartó el retiro sin confirmar.';}catch(cause){error=errorMessage(cause);}finally{saving=false;}}
</script>

<section id="retiros" class="panel space-y-5 p-5 sm:p-6">
	<div class="flex flex-wrap items-center justify-between gap-3"><h2 class="section-title">Retiros y regreso a tu finca</h2><button class="action-button" type="button" onclick={start} disabled={loading||saving||pendingAgreement||!available.length}>Retirar animal</button></div>
	<p class="field-help">Conservá la entrega, los pagos y la liquidación en esta finca. El regreso registra un traslado al potrero que elijas; el animal sigue activo y conserva su propietario y lote.</p>
	<Notice tone="error" message={error}/><Notice tone="success" message={message}/>
	{#if show}
	<form onsubmit={save} class="form-section space-y-5">
		<fieldset disabled={saving} class="space-y-4">
			<h3 class="section-title">{editing?'Revisar retiro pendiente':'Retirar y registrar regreso'}</h3>
			<div class="form-grid">
				<label class="field-label">Animal<select class="field" bind:value={draft.animal} onchange={chooseAnimal} required>{#each available as row}<option value={row.animal}>{row.tag} · {row.name||'Sin nombre'}</option>{/each}</select></label>
				<label class="field-label">Fecha de salida<input class="field" type="date" bind:value={draft.date} min={agreement.start_date} max={farmDate()} required/></label>
				<label class="field-label">Potrero de regreso en {$currentFarm?.name}<select class="field" bind:value={draft.destination} required><option value="">Elegir potrero</option>{#each paddocks as paddock}<option value={paddock.id}>{paddock.name}</option>{/each}</select></label>
				<label class="field-label">Motivo<input class="field" bind:value={draft.reason} maxlength="200" required/></label>
				{#if agreement.kind==='pasture'}<label class="field-label">Mensualidad por animal ({agreement.currency})<input class="field" inputmode="decimal" bind:value={draft.monthly_rate} required/><span class="field-help">Verificá la tarifa acordada para los ciclos pendientes. La fracción se calcula con mensualidad ÷ 30.</span></label>{/if}
				<label class="field-label">Peso de salida (kg){agreement.kind!=='pasture'?' *':' · Opcional'}<input class="field" inputmode="decimal" bind:value={draft.final_weight} required={agreement.kind!=='pasture'}/></label>
				{#if agreement.kind!=='pasture'}<label class="field-label">Precio por kg para liquidar ({agreement.currency})<input class="field" inputmode="decimal" bind:value={draft.price_per_kg} required/></label>{/if}
			</div>
			<label class="field-label">Observaciones<textarea class="field" bind:value={draft.notes} maxlength="500"></textarea></label>
			{#if preview?.rent}<h4 class="font-semibold">Revisar mensualidades y saldo antes del retiro</h4><RentStatement statement={preview.rent} currency={agreement.currency}/>
			{:else if preview?.settlement}{@const settlement=preview.settlement}<div class="notice space-y-2"><p>Gastos de este animal: {moneyLabel(settlement.expenses,agreement.currency)}</p><p>Ganancia neta: {moneyLabel(settlement.net_gain,agreement.currency)}</p><p>Corresponde al propietario: <strong>{moneyLabel(settlement.owner_total,agreement.currency)}</strong></p><p>Corresponde al responsable: <strong>{moneyLabel(settlement.partner_total,agreement.currency)}</strong></p><p class="field-help">Se liquida solo este animal con sus gastos y su parte de gastos comunes. Estos saldos no registran pagos entre las partes.</p></div>{#if Number(settlement.net_gain??0)<0}<label class="flex items-start gap-3 text-sm"><input type="checkbox" bind:checked={draft.accept_loss}/>Confirmo el saldo negativo y su reparto.</label>{/if}
			{:else}<p class="field-help">Completá los datos para revisar el cálculo antes de guardar.</p>{/if}
		</fieldset>
		<div class="form-actions"><button class="action-button" disabled={saving||!preview}>{saving?'Guardando…':'Confirmar retiro y regreso'}</button><button type="button" class="quiet-button" disabled={saving} onclick={()=>show=false}>Cancelar</button>{#if editing}<button type="button" class="quiet-button" disabled={saving} onclick={discard}>Descartar pendiente sin confirmar</button>{/if}</div>
	</form>
	{/if}
	<div class="divide-y">{#each history as record}
		<article class="space-y-3 py-4">
			<div class="flex flex-wrap justify-between gap-3"><h3 class="font-semibold">{agreement.animals.find((r)=>r.animal===record.animal)?.tag??'Animal'} · Salida {record.date}</h3><span class="status-pill">{pendingIds.has(record.id)?'Pendiente de confirmación':'Retiro confirmado'}</span></div>
			<p class="field-help">{record.reason}{record.result?` · ${record.result.external_farm} → ${record.result.destination_farm} / ${record.result.destination_paddock}`:''}</p>
			{#if record.result}<p class="field-help">Entrega: {record.result.entry_date} · {record.result.stay_days} días transcurridos · El historial se conserva.</p>{/if}
			{#if record.rent_statement}<details><summary class="cursor-pointer font-semibold text-sm">Ver estadía, mensualidades y saldo</summary><div class="mt-4"><RentStatement statement={record.rent_statement} currency={agreement.currency}/><a class="quiet-button mt-3" href="#mensualidades">Registrar un pago ya realizado</a></div></details>{/if}
			{#if record.result?.settlement}{@const settlement=record.result.settlement}<p class="notice">Liquidación: propietario {moneyLabel(settlement.owner_total,agreement.currency)} · responsable {moneyLabel(settlement.partner_total,agreement.currency)} · Gastos: {moneyLabel(settlement.expenses,agreement.currency)}</p>{/if}
			{#if record.notes}<p class="field-help break-words">{record.notes}</p>{/if}
			{#if pendingIds.has(record.id)}<button class="quiet-button" type="button" disabled={saving} onclick={()=>review(record)}>Revisar retiro pendiente</button>{/if}
		</article>
	{:else}<p class="empty-state">{loading?'Cargando retiros…':'Los retiros individuales aparecerán aquí sin borrar los animales del acuerdo.'}</p>{/each}</div>
</section>
