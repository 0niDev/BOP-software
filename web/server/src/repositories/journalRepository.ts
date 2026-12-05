import type { Row, SqlDatabase } from "../db/types.js";
import { AppError, ValidationError } from "../domain/errors.js";
import { insertRow, type InsertData } from "./base.js";

export interface JournalEntryHeader {
  company_id: number;
  voucher_number: string;
  voucher_type: string;
  entry_date: string;
  reference_no?: string | null;
  narration?: string | null;
  source_table?: string | null;
  source_id?: number | null;
  is_posted?: number;
  created_by?: number | null;
}

export interface JournalLineRow {
  account_id: number;
  debit: number;
  credit: number;
  party_id?: number | null;
  description?: string | null;
}

/** Maps a voucher type to the numbering_sequences document_type. */
const NUMBERING_DOC_TYPE: Record<string, string> = {
  SALES: "SALES_INVOICE",
  PURCHASE: "PURCHASE_INVOICE",
  PAYMENT: "PAYMENT",
  RECEIPT: "RECEIPT",
  JOURNAL: "JOURNAL_VOUCHER",
  OPENING: "OPENING",
  CUSTOMER: "CUSTOMER",
  SUPPLIER: "SUPPLIER",
};

export class JournalRepository {
  constructor(private readonly db: SqlDatabase) {}

  /**
   * Insert one journal entry header plus all of its lines. Must be called
   * inside a transaction together with whatever else must commit atomically
   * (e.g. the sales invoice row).
   */
  async insertEntry(header: JournalEntryHeader, lines: JournalLineRow[]): Promise<number> {
    if (lines.length < 2) {
      throw new ValidationError("A journal entry needs at least two lines.");
    }
    const entryId = await insertRow(this.db, "journal_entries", {
      ...header,
      is_posted: header.is_posted ?? 1,
    });
    await this.insertLines(entryId, lines);
    return entryId;
  }

  /**
   * Rewrite the header fields an edit may change. The voucher number and the
   * source link stay as issued, so the entry still points at itself.
   */
  async updateHeader(
    id: number,
    header: { entry_date: string; narration: string | null; reference_no: string | null },
  ): Promise<void> {
    await this.db.run(
      "UPDATE journal_entries SET entry_date = ?, narration = ?, reference_no = ? WHERE id = ?",
      [header.entry_date, header.narration, header.reference_no, id],
    );
  }

  /**
   * Replace every line of an entry in one call. Explicit delete-then-insert
   * because SQLite only honours ON DELETE CASCADE with foreign keys enabled,
   * and the hosted driver's pragma is not guaranteed.
   */
  async replaceLines(entryId: number, lines: JournalLineRow[]): Promise<void> {
    if (lines.length < 2) {
      throw new ValidationError("A journal entry needs at least two lines.");
    }
    await this.db.run("DELETE FROM journal_entry_lines WHERE journal_entry_id = ?", [entryId]);
    await this.insertLines(entryId, lines);
  }

  private async insertLines(entryId: number, lines: readonly JournalLineRow[]): Promise<void> {
    for (const [order, line] of lines.entries()) {
      const row: InsertData = {
        journal_entry_id: entryId,
        account_id: line.account_id,
        debit: line.debit,
        credit: line.credit,
        description: line.description ?? null,
        line_order: order,
      };
      if (line.party_id !== undefined && line.party_id !== null) {
        row.party_id = line.party_id;
      }
      await insertRow(this.db, "journal_entry_lines", row);
    }
  }

  /**
   * Atomically allocate the next voucher number, e.g. SI-00001.
   *
   * `numbering_sequences.next_number` holds the *next* number to issue. The
   * upsert bumps it and returns the value that was current (returned as
   * `next_number - 1`, since SQLite RETURNING exposes the post-update row).
   * A brand-new sequence starts at 2 so its first issued number is 1. This
   * keeps numbers gap-free and matches the stored value the Python app left.
   */
  async nextVoucherNumber(companyId: number, documentType: string): Promise<string> {
    const seqDocType = NUMBERING_DOC_TYPE[documentType] ?? documentType;
    const row = await this.db.get<{ prefix: string; next_number: number; padding: number }>(
      `INSERT INTO numbering_sequences (company_id, document_type, prefix, next_number, padding)
       VALUES (?, ?, ?, 2, 5)
       ON CONFLICT(company_id, document_type) DO UPDATE SET
           next_number = next_number + 1
       RETURNING prefix, next_number - 1 AS next_number, padding`,
      [companyId, seqDocType, `${seqDocType}-`],
    );
    if (!row) {
      throw new AppError("Failed to allocate a voucher number.", "NUMBERING_ERROR", 500);
    }
    return `${row.prefix}${String(row.next_number).padStart(Number(row.padding), "0")}`;
  }

  async findById(id: number): Promise<Row | undefined> {
    return this.db.get<Row>("SELECT * FROM journal_entries WHERE id = ?", [id]);
  }

  async voucherExists(companyId: number, voucherNumber: string): Promise<boolean> {
    const row = await this.db.get<{ id: number }>(
      "SELECT id FROM journal_entries WHERE company_id = ? AND voucher_number = ?",
      [companyId, voucherNumber],
    );
    return row !== undefined;
  }

  /** A manual voucher with this exact number: the one a reversal points at. */
  async findManualByVoucherNumber(
    companyId: number,
    voucherNumber: string,
  ): Promise<Row | undefined> {
    return this.db.get<Row>(
      `SELECT id, voucher_number FROM journal_entries
        WHERE company_id = ? AND voucher_number = ? AND voucher_type = 'JOURNAL'
          AND source_table = 'journal_entries'`,
      [companyId, voucherNumber],
    );
  }

  /**
   * A manual voucher that references `voucherNumber`. Reversal is the only
   * path that sets a manual voucher's reference to another voucher number, so
   * a hit means this entry has already been reversed.
   */
  async findManualReferencing(
    companyId: number,
    voucherNumber: string,
  ): Promise<Row | undefined> {
    return this.db.get<Row>(
      `SELECT id, voucher_number FROM journal_entries
        WHERE company_id = ? AND reference_no = ? AND voucher_type = 'JOURNAL'
          AND source_table = 'journal_entries'`,
      [companyId, voucherNumber],
    );
  }

  /**
   * Manual journal vouchers only. Expenses, banking and assets also post
   * `JOURNAL`-type entries, so `source_table = 'journal_entries'` is the
   * discriminator — every manual voucher points at itself.
   */
  async listManual(
    companyId: number,
    from?: string | null,
    to?: string | null,
  ): Promise<Row[]> {
    let sql = `
      SELECT je.id, je.voucher_number, je.entry_date, je.narration, je.reference_no,
             COALESCE(SUM(jel.debit), 0) AS total_debit,
             COUNT(jel.id) AS line_count,
             -- Vouchers posted by a data-correction script have no user; the
             -- screen tags them so nobody mistakes them for a typed voucher.
             CASE WHEN je.created_by IS NULL THEN 1 ELSE 0 END AS is_system
        FROM journal_entries je
        LEFT JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
       WHERE je.company_id = ? AND je.voucher_type = 'JOURNAL'
         AND je.source_table = 'journal_entries'`;
    const params: Array<string | number> = [companyId];
    if (from) {
      sql += " AND je.entry_date >= ?";
      params.push(from);
    }
    if (to) {
      sql += " AND je.entry_date <= ?";
      params.push(to);
    }
    sql += " GROUP BY je.id ORDER BY je.entry_date DESC, je.id DESC";
    return this.db.all<Row>(sql, params);
  }

  async findLinesForEntry(journalEntryId: number): Promise<Row[]> {
    return this.db.all<Row>(
      `SELECT jel.*, a.account_code, a.account_name
       FROM journal_entry_lines jel
       JOIN accounts a ON a.id = jel.account_id
       WHERE jel.journal_entry_id = ?
       ORDER BY jel.line_order`,
      [journalEntryId],
    );
  }

  async findEntriesForAccount(
    accountId: number,
    dateFrom?: string,
    dateTo?: string,
  ): Promise<Row[]> {
    let sql = `
      SELECT je.id, je.voucher_number, je.voucher_type, je.entry_date,
             je.narration, jel.debit, jel.credit, jel.description
      FROM journal_entry_lines jel
      JOIN journal_entries je ON je.id = jel.journal_entry_id
      WHERE jel.account_id = ? AND je.is_posted = 1`;
    const params: Array<string | number> = [accountId];
    if (dateFrom) {
      sql += " AND je.entry_date >= ?";
      params.push(dateFrom);
    }
    if (dateTo) {
      sql += " AND je.entry_date <= ?";
      params.push(dateTo);
    }
    sql += " ORDER BY je.entry_date, je.id";
    return this.db.all<Row>(sql, params);
  }

  async findBySource(sourceTable: string, sourceId: number): Promise<Row | undefined> {
    return this.db.get<Row>(
      "SELECT * FROM journal_entries WHERE source_table = ? AND source_id = ?",
      [sourceTable, sourceId],
    );
  }
}
