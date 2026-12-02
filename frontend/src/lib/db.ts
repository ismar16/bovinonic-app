import Dexie, { type EntityTable } from 'dexie';

export interface Farm {
	id: string;
	name: string;
	location: string;
	updated_at: string;
}

export interface Owner {
	id: string;
	farm: string;
	name: string;
	id_number: string;
	phone: string;
	updated_at: string;
}

export interface Brand {
	id: string;
	farm: string;
	title_owner: string | null;
	code: string;
	updated_at: string;
}

export interface Paddock {
	area?: string | null;
	area_unit?: 'mz' | 'ha' | 'm2';
	max_occupation_days?: number | null;
	id: string;
	farm: string;
	name: string;
	updated_at: string;
}

export interface Animal {
	birth_record?: string | null;
	last_calving?: string | null;
	paddock_since?: string | null;
	paddock_movement?: string | null;
	id: string;
	farm: string;
	tag: string;
	name: string;
	sex: 'M' | 'H';
	category: string;
	birth_date: string | null;
	mother: string | null;
	father: string | null;
	paddock: string | null;
	lot?: string | null;
	owner: string | null;
	brand: string | null;
	status: 'active' | 'sold' | 'dead' | 'culled';
	status_changed_at?: string | null;
	status_reason?: string;
	photo_url?: string;
	updated_at: string;
}

export interface Weighing {
	source_type?: 'manual' | 'agreement_initial' | 'agreement_final' | 'sale' | 'birth';
	source_id?: string | null;
	voided?: boolean;
	id: string;
	animal: string;
	date: string;
	weight_kg: string;
	updated_at?: string;
}

export interface DailyMilkProduction {
	id: string; farm: string; date: string; liters: string; notes: string; updated_at?: string;
}

export interface Milking {
	id: string;
	animal: string;
	date: string;
	shift: 'AM' | 'PM';
	liters: string;
	updated_at?: string;
}

export interface ReproductiveEvent {
	calving_record?: string | null;
	id: string;
	animal: string;
	date: string;
	type: 'heat' | 'service' | 'palpation' | 'calving' | 'drying_off' | 'abortion';
	service_method?: 'natural' | 'ai' | null;
	bull_straw?: string;
	palpation_result?: 'pregnant' | 'empty' | null;
	estimated_calving_date?: string | null;
	suggested_drying_off_date?: string | null;
	updated_at?: string;
}

export interface HealthEvent {
	id: string;
	animal: string;
	date: string;
	type: 'vaccine' | 'deworming' | 'antibiotic' | 'vitamin';
	product: string;
	dose?: string;
	withdrawal_days: number;
	withdrawal_end_date?: string | null;
	updated_at?: string;
}

export interface OutboxRecord {
	id?: number;
	collection:
		| 'animals'
		| 'owners'
		| 'brands'
		| 'paddocks'
		| 'paddock_movements'
		| 'lots'
		| 'agreements'
		| 'pasture_payments'
		| 'agreement_withdrawals'
		| 'sales'
		| 'sale_payments'
		| 'sale_expenses'
		| 'weighings'
		| 'milkings'
		| 'daily_milk'
		| 'reproductive_events'
		| 'calvings'
		| 'health_events';
	record_id: string;
	payload: Record<string, unknown>;
	created_at: string;
}

export interface SyncMeta {
	key: string;
	value: string;
}

export interface PaddockMovement {
	id: string; farm: string; date: string; destination: string; lot: string | null; notes: string;
	animals: { animal: string; from_paddock: string | null; previous_movement: string | null }[];
	updated_at?: string;
}

export interface AnimalLot {
	id: string;
	farm: string;
	name: string;
	description: string;
	updated_at?: string;
}

export interface AgreementAnimal {
	animal: string; tag: string; name: string;
	initial_weight: string | null; final_weight: string | null;
	price_per_kg: string | null; final_date: string | null;
}
export interface AgreementExpense {
	id: string; date: string; concept: string; amount: string;
	paid_by: 'owner' | 'partner'; animal: string | null;
}
export interface AgreementSettlement {
	kind: string; expenses: string; owner_paid: string; partner_paid: string;
	partner_reimbursement?: string;
	lines?: { animal: string; gain_kg: string; sale_value: string; initial_value: string; gain_value: string; assigned_expenses: string }[];
	sale_value?: string; initial_value?: string; gain_value?: string; net_gain?: string;
	owner_part?: string; partner_part?: string; owner_total?: string; partner_total?: string;
}
export interface AnimalAgreement {
	withdrawals?: AgreementWithdrawal[];
	pasture_costs?: AgreementExpense[];
	id: string; farm: string; title: string; owner_name: string; partner_name: string; external_farm: string;
	kind: 'weight_gain' | 'sale' | 'offspring' | 'pasture'; currency: 'NIO' | 'USD'; owner_share: string;
	start_date: string; end_date: string | null; status: 'active' | 'settled'; notes: string;
	animals: AgreementAnimal[]; expenses: AgreementExpense[]; settlement?: AgreementSettlement | null;
	accept_loss?: boolean; updated_at?: string;
	sale_receipts?: { sale: string; reference?: string | null; date: string; animals: string[] }[];
}

export interface SaleLine {
	subsequent_pasture_costs?: AgreementExpense[];
	animal: string; tag: string; name?: string; weight_kg: string; price_per_kg: string;
	agreement: string | null; agreement_version: string | null;
	expenses: { concept: string; amount: string; paid_by: 'owner' | 'partner' }[];
	value?: string; settlement?: AgreementSettlement | null;
	allocated_expenses?: AgreementExpense[]; agreement_title?: string; partner_name?: string;
	subsequent_expenses?: SaleExpense[]; original_settlement?: AgreementSettlement | null;
	expenses_total?: string; net_after_expenses?: string;
	owner_name?: string; kind?: string | null; initial_weight?: string | null; owner_share?: string;
}
export interface AnimalSale {
	number?: number | null; reference?: string | null;
	id: string; farm: string; date: string; buyer: string; buyer_phone: string; currency: 'NIO' | 'USD';
	notes: string; lines: SaleLine[]; total?: string; updated_at?: string; accept_loss?: boolean;
}
export interface SaleExpense {
 id: string; farm: string; sale: string; animal: string; date: string; concept: string; amount: string;
 paid_by: 'owner' | 'partner'; created_at?: string; updated_at?: string; accept_loss?: boolean;
}
export interface PasturePayment {
	cycle_start?: string | null;
	id: string; farm: string; agreement: string; period: string; date: string; price_per_animal: string;
	animal_ids?: string[]; animals?: { animal: string; tag: string; name: string; amount?: string; billing?: Omit<RentCycle, 'paid' | 'balance'> }[];
	total?: string; currency?: 'NIO' | 'USD'; recipient?: string; notes: string; updated_at?: string;
}

export interface RentCycle {
	start: string; end: string; days: number; partial: boolean;
	amount: string; paid: string; balance: string;
}
export interface RentStatement {
	entry_date: string; exit_date: string; stay_days: number;
	monthly_rate: string; total: string; paid: string; balance: string; cycles: RentCycle[];
}
export interface AgreementWithdrawal {
	batch_id?: string | null; batch_size?: number;
	id: string; farm: string; agreement: string; animal: string; date: string; reason: string;
	destination: string; notes: string; animal_version: string; agreement_version: string;
	final_weight: string | null; price_per_kg: string | null; monthly_rate: string | null;
	accept_loss?: boolean; updated_at?: string;
	result?: {
		entry_date: string; exit_date: string; stay_days: number; external_farm: string;
		partner_name: string; destination_farm: string; destination_paddock: string;
		kind: AnimalAgreement['kind']; currency: 'NIO' | 'USD'; owner_share: string;
		movement: string; allocated_expenses: AgreementExpense[]; settlement?: AgreementSettlement;
		rent_at_withdrawal?: RentStatement;
	};
	rent_statement?: RentStatement | null;
}

export interface CalvingCalf {
	mode: 'new' | 'existing' | 'stillborn'; animal: string | null; sex?: 'H' | 'M' | 'unknown';
	tag?: string; name?: string; weight_kg: string | null;
}
export interface CalvingLocation {
	change_mother_lot: boolean; mother_lot: string | null; change_mother_paddock: boolean; mother_paddock: string | null;
	calf_lot: string | null; calf_paddock: string | null; calf_owner: string | null;
}
export interface CalvingRecord {
	id: string; farm: string; mother: string; date: string; delivery: 'normal' | 'assisted' | 'complicated';
	maternal_status: 'keep' | 'cow_lactating' | 'cow_nursing' | 'cow_dry'; mother_version: string;
	calves: CalvingCalf[]; location: CalvingLocation; notes: string; updated_at?: string;
	result?: { calves: (CalvingCalf & {outcome:'alive'|'stillborn';provisional?:boolean})[]; event:string; movement:string|null; mother_category:string };
}

export interface SalePayment {
	id: string; farm: string; sale: string; date: string; amount: string;
	method: 'cash' | 'transfer' | 'other'; reference: string; updated_at?: string;
}

class GanaderiaDB extends Dexie {
	agreement_withdrawals!: EntityTable<AgreementWithdrawal, 'id'>;
	calvings!: EntityTable<CalvingRecord, 'id'>;
	pasture_payments!: EntityTable<PasturePayment, 'id'>;
	paddock_movements!: EntityTable<PaddockMovement, 'id'>;
	sale_expenses!: EntityTable<SaleExpense, 'id'>;
	sales!: EntityTable<AnimalSale, 'id'>;
	sale_payments!: EntityTable<SalePayment, 'id'>;
	agreements!: EntityTable<AnimalAgreement, 'id'>;
	lots!: EntityTable<AnimalLot, 'id'>;
	farms!: EntityTable<Farm, 'id'>;
	owners!: EntityTable<Owner, 'id'>;
	brands!: EntityTable<Brand, 'id'>;
	paddocks!: EntityTable<Paddock, 'id'>;
	animals!: EntityTable<Animal, 'id'>;
	weighings!: EntityTable<Weighing, 'id'>;
	daily_milk!: EntityTable<DailyMilkProduction, 'id'>;
	milkings!: EntityTable<Milking, 'id'>;
	reproductive_events!: EntityTable<ReproductiveEvent, 'id'>;
	health_events!: EntityTable<HealthEvent, 'id'>;
	outbox!: EntityTable<OutboxRecord, 'id'>;
	sync_meta!: EntityTable<SyncMeta, 'key'>;

	constructor() {
		super('ganaderia');
		this.version(1).stores({
			farms: 'id, name, updated_at',
			owners: 'id, farm, name, updated_at',
			brands: 'id, farm, code, updated_at',
			paddocks: 'id, farm, name, updated_at',
			animals: 'id, farm, tag, status, updated_at',
			weighings: 'id, animal, date, updated_at',
			milkings: 'id, animal, date, updated_at',
			reproductive_events: 'id, animal, date, type, updated_at',
			health_events: 'id, animal, date, type, updated_at',
			outbox: '++id, collection, record_id, created_at',
			sync_meta: 'key'
		});
		this.version(2).stores({
			lots: 'id, farm, name, updated_at',
			animals: 'id, farm, tag, status, lot, updated_at'
		});
		this.version(3).stores({ agreements: 'id, farm, status, start_date, updated_at' });
		this.version(4).stores({ sales: 'id, farm, date, updated_at', sale_payments: 'id, farm, sale, date, updated_at' });
		this.version(5).stores({ sale_expenses: 'id, farm, sale, animal, date, updated_at' });
		this.version(6).stores({ daily_milk: 'id, farm, date, [farm+date], updated_at' });
		this.version(7).stores({ paddock_movements: 'id, farm, date, destination, lot, updated_at' });
		this.version(8).stores({ pasture_payments: 'id, farm, agreement, period, date, updated_at' });
		this.version(9).stores({ calvings: 'id, farm, mother, date, updated_at' });
		this.version(10).stores({ agreement_withdrawals: 'id, farm, agreement, animal, date, updated_at' });
	}
}

export const db = new GanaderiaDB();
