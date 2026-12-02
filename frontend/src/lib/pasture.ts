import type { Animal, AnimalAgreement, PasturePayment, RentCycle, RentStatement } from './db';
import { units, decimal, rounded } from './agreements';
import { validDate } from './forms';
import { addDateDays } from './dates';

export function periodEnd(month: string): string {
	if (!/^\d{4}-\d{2}$/.test(month) || !validDate(`${month}-01`)) throw new Error('Elegí un mes válido.');
	const start = new Date(`${month}-01T12:00:00Z`); start.setUTCMonth(start.getUTCMonth()+1);
	return addDateDays(start.toISOString().slice(0,10),-1);
}
export function paymentAnimals(payment: PasturePayment): string[] { return payment.animal_ids ?? payment.animals?.map((r) => r.animal) ?? []; }
export function rentTotal(payment: PasturePayment): string { return payment.total ?? decimal(units(payment.price_per_animal,1n,999999999n)*BigInt(paymentAnimals(payment).length)); }

export function cycleDate(entry: string, month: string): string {
	if (!validDate(entry) || !/^\d{4}-\d{2}$/.test(month) || !validDate(month+'-01')) throw new Error('Revisá la fecha de entrega y el ciclo.');
	const last = new Date(month+'-01T12:00:00Z'); last.setUTCMonth(last.getUTCMonth()+1); last.setUTCDate(0);
	return `${month}-${String(Math.min(Number(entry.slice(8)), last.getUTCDate())).padStart(2,'0')}`;
}
export function nextCycle(entry: string, start: string): string {
	const next = new Date(start.slice(0,7)+'-01T12:00:00Z'); next.setUTCMonth(next.getUTCMonth()+1);
	return cycleDate(entry,next.toISOString().slice(0,7));
}
export function paymentCycleStart(agreement: AnimalAgreement, payment: PasturePayment): string {
	return payment.cycle_start ?? cycleDate(agreement.start_date,payment.period.slice(0,7));
}
export function cycleCharge(entry: string, start: string, exit: string | null, rate: string): Omit<RentCycle,'paid'|'balance'> {
	const fullEnd = nextCycle(entry,start), end = exit && exit < fullEnd ? exit : fullEnd;
	const days = Math.max(0,Math.round((Date.parse(end+'T12:00:00Z')-Date.parse(start+'T12:00:00Z'))/86400000));
	const partial = end < fullEnd;
	const cents = units(rate,1n,999999999n);
	return {start,end,days,partial,amount:decimal(partial ? rounded(cents*BigInt(days),30n) : cents)};
}
export function animalExit(agreement: AnimalAgreement, animals: Animal[], animal: string): string | null {
	const record = animals.find((a) => a.id === animal);
	return agreement.withdrawals?.find((r) => r.animal === animal)?.date
		?? agreement.sale_receipts?.find((r) => r.animals.includes(animal))?.date
		?? (record?.status !== 'active' ? record?.status_changed_at ?? null : null);
}
export function rentCycles(agreement: AnimalAgreement, today: string): {start:string;end:string}[] {
	const result=[];
	for (let start=agreement.start_date; start<=today && result.length<1200; start=nextCycle(agreement.start_date,start)) {
		if (agreement.end_date && start>=agreement.end_date) break;
		const end=nextCycle(agreement.start_date,start);
		const partial=agreement.withdrawals?.some((r) => r.date>start && r.date<end);
		if (end<=today || partial) result.push({start,end}); else break;
	}
	return result;
}
export function rentStatement(agreement: AnimalAgreement, animal: string, exit: string, rate: string, payments: PasturePayment[]): RentStatement {
	if (!validDate(exit) || exit<agreement.start_date) throw new Error('La salida debe ser posterior o igual a la entrega.');
	const paidByCycle=new Map<string,bigint>(), rates=new Map<string,string>();
	for (const payment of payments.filter((p) => p.agreement===agreement.id && paymentAnimals(p).includes(animal))) {
		const key=paymentCycleStart(agreement,payment);
		const row=payment.animals?.find((r) => r.animal===animal);
		paidByCycle.set(key,(paidByCycle.get(key)??0n)+units(row?.amount??payment.price_per_animal));
		rates.set(key,payment.price_per_animal);
	}
	const cycles:RentCycle[]=[];
	for (let start=agreement.start_date;start<exit;start=nextCycle(agreement.start_date,start)) {
		if (cycles.length>=1200) throw new Error('Revisá la fecha de entrega: supera los 100 años.');
		const full=nextCycle(agreement.start_date,start)<=exit;
		const row=cycleCharge(agreement.start_date,start,exit,full ? rates.get(start)??rate : rate);
		const paid=paidByCycle.get(start)??0n;
		cycles.push({...row,paid:decimal(paid),balance:decimal(units(row.amount)-paid)});
	}
	const total=cycles.reduce((sum,r) => sum+units(r.amount),0n), paid=[...paidByCycle.values()].reduce((a,b) => a+b,0n);
	return {entry_date:agreement.start_date,exit_date:exit,stay_days:Math.round((Date.parse(exit+'T12:00:00Z')-Date.parse(agreement.start_date+'T12:00:00Z'))/86400000),monthly_rate:decimal(units(rate,1n,999999999n)),total:decimal(total),paid:decimal(paid),balance:decimal(total-paid),cycles};
}

export function eligibleRentAnimals(agreement: AnimalAgreement, animals: Animal[], period: string) {
	if (!/^\d{4}-\d{2}$/.test(period)) return [];
	return agreement.animals.filter((row) => {
		const exit = animalExit(agreement,animals,row.animal);
		const start=cycleDate(agreement.start_date,period);
		return start>=agreement.start_date && !(exit && exit<=start);
	});
}

export function validatePasturePayment(input: PasturePayment, agreement: AnimalAgreement, existing: PasturePayment[], today: string): PasturePayment {
	const data = structuredClone(input), end = periodEnd(data.period.slice(0,7));
	if (agreement.kind !== 'pasture' || data.agreement !== agreement.id || data.farm !== agreement.farm) throw new Error('Seleccioná un acuerdo de pasto alquilado de esta finca.');
	if (data.period !== data.period.slice(0,7)+'-01' || data.period > today.slice(0,7)+'-01' || end < agreement.start_date || (agreement.end_date && data.period > agreement.end_date)) throw new Error('El mes debe corresponder al período del acuerdo y no ser futuro.');
	if (!validDate(data.date) || data.date > today || data.date < agreement.start_date || data.date < data.period) throw new Error('La fecha del pago debe estar entre el inicio del mes/acuerdo y hoy.');
	const ids = paymentAnimals(data);
	if (!ids.length || ids.length > 500 || new Set(ids).size !== ids.length || ids.some((id) => !agreement.animals.some((a) => a.animal === id))) throw new Error('Elegí entre 1 y 500 animales distintos de este acuerdo.');
	const paid = new Set(existing.filter((p) => p.id !== data.id && p.agreement === data.agreement && p.period === data.period).flatMap(paymentAnimals));
	if (ids.some((id) => paid.has(id))) throw new Error('Hay animales con una mensualidad registrada o pendiente para este mes. Revisá el historial.');
	data.price_per_animal = decimal(units(data.price_per_animal,1n,999999999n)); data.animal_ids = ids;
	if (data.cycle_start) {
		if (data.cycle_start!==cycleDate(agreement.start_date,data.period.slice(0,7)) || data.cycle_start<agreement.start_date || data.cycle_start>today) throw new Error('El ciclo debe comenzar en el aniversario de la entrega.');
		data.animals=ids.map((id) => {
			const original=agreement.animals.find((r) => r.animal===id)!;
			const exit=agreement.withdrawals?.find((r) => r.animal===id)?.date ?? agreement.sale_receipts?.find((r) => r.animals.includes(id))?.date ?? null;
			if (exit && exit<=data.cycle_start!) throw new Error('El animal ya había salido al comenzar este ciclo.');
			const billing=cycleCharge(agreement.start_date,data.cycle_start!,exit,data.price_per_animal);
			const withdrawal=agreement.withdrawals?.find((r)=>r.animal===id);
			if (billing.partial && withdrawal?.monthly_rate && units(withdrawal.monthly_rate)!==units(data.price_per_animal)) throw new Error('Usá la mensualidad confirmada en el retiro para pagar su fracción final.');
			if (data.date<billing.end) throw new Error('El pago se registra al cumplir el ciclo o al retirar al animal.');
			return {animal:id,tag:original.tag,name:original.name,amount:billing.amount,billing};
		});
		data.total=decimal(data.animals.reduce((sum,row) => sum+units(row.amount!),0n));
	} else data.total = decimal(units(data.price_per_animal)*BigInt(ids.length));
	units(data.total,1n);
	data.currency = agreement.currency; data.recipient = agreement.partner_name;
	data.notes = data.notes.trim(); if (data.notes.length > 500) throw new Error('Las observaciones admiten hasta 500 caracteres.');
	return data;
}
