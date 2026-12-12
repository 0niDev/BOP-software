/**
 * Banker module: records payments received and made for display only. Nothing
 * here posts a journal entry, so these rows never move a ledger or balance.
 */
import type { SqlDatabase } from "../db/types.js";
import { validateIsoDate } from "../domain/dateValidation.js";
import { NotFoundError, ValidationError } from "../domain/errors.js";
import { toStorage } from "../domain/money.js";
import {
  BankerPaymentRepository,
  type BankerPaymentDirection,
  type BankerPaymentRow,
} from "../repositories/bankerPaymentRepository.js";

export interface CreateBankerPaymentInput {
  direction: BankerPaymentDirection;
  date: string;
  counterparty: string;
  amount: number | string;
  notes?: string | null;
  createdBy?: number | null;
  companyId?: number;
}

export class BankerPaymentService {
  private readonly repo: BankerPaymentRepository;

  constructor(
    db: SqlDatabase,
    private readonly companyId = 1,
  ) {
    this.repo = new BankerPaymentRepository(db);
  }

  list(): Promise<BankerPaymentRow[]> {
    return this.repo.list(this.companyId);
  }

  async create(input: CreateBankerPaymentInput): Promise<BankerPaymentRow> {
    if (input.direction !== "RECEIVED" && input.direction !== "DONE") {
      throw new ValidationError("Direction must be RECEIVED or DONE.");
    }
    validateIsoDate(input.date);
    const counterparty = input.counterparty.trim();
    if (!counterparty) throw new ValidationError("Name of the payer/payee is required.");
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new ValidationError("Amount must be greater than zero.");
    }

    const id = await this.repo.insert({
      company_id: input.companyId ?? this.companyId,
      direction: input.direction,
      payment_date: input.date,
      counterparty,
      amount: toStorage(amount),
      notes: input.notes?.trim() || null,
      created_by: input.createdBy ?? null,
    });
    const row = await this.repo.findById(id, input.companyId ?? this.companyId);
    if (!row) throw new NotFoundError("Banker payment not found.");
    return row;
  }

  async delete(id: number): Promise<void> {
    if (!(await this.repo.delete(id, this.companyId))) {
      throw new NotFoundError("Banker payment not found.");
    }
  }
}
