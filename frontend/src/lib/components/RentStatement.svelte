<script lang="ts">
	import type { RentStatement } from '$lib/db';
	import { moneyLabel } from '$lib/agreements';
	let { statement, currency }: { statement: RentStatement; currency:'NIO'|'USD' } = $props();
</script>
<div class="space-y-4">
	<p class="field-help">Entrega: {statement.entry_date} · Salida: {statement.exit_date} · {statement.stay_days} días transcurridos.</p>
	<div class="grid gap-3 sm:grid-cols-3">
		{#each [{label:'Alquiler calculado',amount:statement.total},{label:'Pagado por este animal',amount:statement.paid},{label:'Saldo al retiro',amount:statement.balance}] as item}
			<div class="form-section"><p class="field-help">{item.label}</p><p class="text-lg font-semibold">{moneyLabel(item.amount,currency)}</p></div>
		{/each}
	</div>
	{#each statement.cycles as cycle}
		<div class="rounded-xl border p-3">
			<div class="flex flex-wrap justify-between gap-2"><strong class="text-sm">{cycle.start} → {cycle.end}</strong><span class="status-pill">{Number(cycle.balance)>0?'Pendiente':Number(cycle.balance)<0?'Diferencia a favor':'Pagado'}</span></div>
			<p class="field-help mt-2">{cycle.partial?`${cycle.days} días × mensualidad ÷ 30`:'Un mes cumplido'} · Calculado: {moneyLabel(cycle.amount,currency)} · Pagado: {moneyLabel(cycle.paid,currency)} · Diferencia: {moneyLabel(cycle.balance,currency)}</p>
		</div>
	{/each}
	<p class="field-help">Los ciclos comienzan en el día de entrega. Se cuentan los días transcurridos hasta la salida. Los ciclos pagados conservan su tarifa; para los pendientes se usa la mensualidad indicada. Este cálculo no registra un pago.</p>
	{#if Number(statement.balance)<0}<p class="notice">Los pagos superan el alquiler calculado. Revisá esa diferencia con el responsable; no se registra un reembolso automático.</p>{/if}
</div>
