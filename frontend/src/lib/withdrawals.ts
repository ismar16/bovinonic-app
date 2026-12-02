import type { AgreementWithdrawal, Animal, AnimalAgreement, PasturePayment } from './db';
import { animalInStay, decimal, units } from './agreements';
import { validDate } from './forms';
import { saleLinePreview } from './sales';
import { rentStatement, paymentAnimals, paymentCycleStart } from './pasture';

export function withdrawalPreview(input: AgreementWithdrawal, agreement: AnimalAgreement, payments: PasturePayment[]) {
	if (agreement.kind==='pasture') return {rent:rentStatement(agreement,input.animal,input.date,input.monthly_rate??'',payments),settlement:null};
	const row=agreement.animals.find((r) => r.animal===input.animal);
	if (!row) throw new Error('Seleccioná un animal de este acuerdo.');
	return {rent:null,settlement:saleLinePreview({animal:row.animal,tag:row.tag,weight_kg:input.final_weight??'',price_per_kg:input.price_per_kg??'',agreement:agreement.id,agreement_version:agreement.updated_at??null,expenses:[]},agreement).settlement};
}

export function validateWithdrawal(input: AgreementWithdrawal, agreement: AnimalAgreement, animal: Animal | undefined, payments: PasturePayment[], today: string): AgreementWithdrawal {
	const data=structuredClone(input);
	if (data.agreement!==agreement.id || data.farm!==agreement.farm || !animalInStay(agreement,data.animal) || !animal || animal.id!==data.animal || animal.farm!==agreement.farm || animal.status!=='active') throw new Error('Seleccioná un animal activo que permanezca en este acuerdo.');
	if (!validDate(data.date) || data.date<agreement.start_date || data.date>today || (animal.birth_date && data.date<animal.birth_date) || (animal.paddock_since && data.date<animal.paddock_since)) throw new Error('Revisá la salida respecto a la entrega y el último traslado.');
	if (!data.destination) throw new Error('Elegí el potrero de regreso a tu finca.');
	if (!agreement.updated_at || data.agreement_version!==agreement.updated_at || data.animal_version!==animal.updated_at) throw new Error('El animal o el acuerdo cambiaron. Sincronizá y revisá el retiro.');
	data.reason=data.reason.trim();data.notes=data.notes.trim();
	if (!data.reason || data.reason.length>200 || data.notes.length>500) throw new Error('Indicá el motivo (hasta 200 caracteres) y revisá las observaciones (hasta 500).');
	data.final_weight=data.final_weight ? decimal(units(data.final_weight,1n,9999999n)) : null;
	if (agreement.kind==='pasture') {
		data.monthly_rate=decimal(units(data.monthly_rate,1n,999999999n)); data.price_per_kg=null;
		if (payments.some((p) => p.agreement===agreement.id && paymentAnimals(p).includes(data.animal) && paymentCycleStart(agreement,p)>data.date)) throw new Error('Hay pagos de ciclos posteriores a la salida. Revisá las fechas.');
	} else {
		if (!data.final_weight) throw new Error('Indicá el peso final para liquidar este animal.');
		data.price_per_kg=decimal(units(data.price_per_kg,1n,999999999n));data.monthly_rate=null;
	}
	const preview=withdrawalPreview(data,agreement,payments);
	if (Number(preview.settlement?.net_gain??0)<0 && data.accept_loss!==true) throw new Error('La liquidación tiene pérdida. Confirmá expresamente su reparto.');
	delete data.result; delete data.rent_statement; delete data.updated_at;
	return data;
}

export function validateWithdrawalBatch(inputs:AgreementWithdrawal[],agreement:AnimalAgreement,animals:Animal[],payments:PasturePayment[],today:string,batchId:string):AgreementWithdrawal[]{
	if(!inputs.length||inputs.length>500)throw new Error('Agregá entre 1 y 500 animales a la lista.');
	if(new Set(inputs.map((r)=>r.animal)).size!==inputs.length||new Set(inputs.map((r)=>r.id)).size!==inputs.length)throw new Error('La lista contiene animales repetidos.');
	if(inputs.some((r)=>['agreement','date','destination','reason','notes'].some((key)=>r[key as keyof AgreementWithdrawal]!==inputs[0][key as keyof AgreementWithdrawal])))throw new Error('Revisá la fecha y el destino común de la lista.');
	return inputs.map((input)=>{
		try{return {...validateWithdrawal(input,agreement,animals.find((a)=>a.id===input.animal),payments,today),batch_id:batchId,batch_size:inputs.length};}
		catch(cause){const tag=agreement.animals.find((r)=>r.animal===input.animal)?.tag??'Animal';throw new Error(`${tag}: ${cause instanceof Error?cause.message:'Revisá los datos del retiro.'}`);}
	});
}
