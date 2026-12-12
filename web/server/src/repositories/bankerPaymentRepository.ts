import type { SqlDatabase } from "../db/types.js";
import { insertRow, type InsertData } from "./base.js";

export type BankerPaymentDirection = "RECEIVED" | "DONE";

export interface BankerPaymentRow {
  id: number;
  company_id: number;
  direction: BankerPaymentDirection;
  payment_date: string;
  counterparty: string;
  amount: number;
  notes: string | null;
  created_by: number | null;
  created_at: string;
}

export class BankerPaymentRepository {
  constructor(private readonly db: SqlDatabase) {}

  list(companyId = 1, limit = 500): Promise<BankerPaymentRow[]> {
    return this.db.all<BankerPaymentRow>(
      `SELECT * FROM banker_payments
       WHERE company_id = ?
       ORDER BY payment_date DESC, id DESC LIMIT ?`,
      [companyId, limit],
    );
  }

  findById(id: number, companyId = 1): Promise<BankerPaymentRow | undefined> {
    return this.db.get<BankerPaymentRow>(
      "SELECT * FROM banker_payments WHERE id = ? AND company_id = ?",
      [id, companyId],
    );
  }

  insert(data: InsertData): Promise<number> {
    return insertRow(this.db, "banker_payments", data);
  }

  async delete(id: number, companyId = 1): Promise<boolean> {
    const result = await this.db.run(
      "DELETE FROM banker_payments WHERE id = ? AND company_id = ?",
      [id, companyId],
    );
    return result.changes > 0;
  }
}
