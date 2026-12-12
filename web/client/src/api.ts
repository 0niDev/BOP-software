import type {
  Account,
  AccountLedger,
  AccountType,
  AllPartyLedgers,
  Asset,
  BackupStatus,
  BalanceSheet,
  BankAccount,
  BankTransaction,
  BankerPayment,
  BankerPaymentDirection,
  Bom,
  BomComponent,
  Cheque,
  ConsumptionLine,
  LedgerEntry,
  MirrorStatus,
  ReplicaStatus,
  CreatedPurchaseInvoice,
  CreatedSalesInvoice,
  CreatePurchaseInvoiceRequest,
  CreateSalesInvoiceRequest,
  CustomHeading,
  CustomReport,
  CustomReportKind,
  CustomerRecoveryResult,
  ExpenseReportResult,
  DashboardData,
  DatabaseInfo,
  DbCurrent,
  DeletedRecord,
  Expense,
  ExpenseResult,
  JournalEntryDetail,
  JournalEntryResult,
  JournalVoucherReportResult,
  ManualJournalEntry,
  Item,
  ItemConsumption,
  ItemTag,
  MaterialsConsumption,
  TagConsumption,
  OpeningBalanceChange,
  OrderComponent,
  Party,  PartyBalance,
  PartyProductSales,
  PartyType,
  Payment,
  PaymentResult,
  PackingOrder,
  ProductionOrder,
  ProfitAndLoss,
  PurchaseInvoice,
  Receipt,
  ReportsBundle,
  Role,
  SalesInvoice,
  SettingsGroups,
  SettlementMethod,
  ShortcutEntry,
  StockLedgerReset,
  StockValueEntry,
  TaxRate,
  TrialBalance,
  User,
  UserRow,
} from "./types";

export interface ReturnLineBody {
  itemId: number;
  quantity: number;
  unitCost: number;
  destination?: "INVENTORY" | "WASTE";
}

export interface ReturnBody {
  partyId: number;
  returnDate: string;
  items: ReturnLineBody[];
  notes?: string | null;
}

const TOKEN_KEY = "bop-erp.token";

/**
 * `?from=&to=` (plus extra flags) for the report endpoints, omitting empty
 * values. Extras go through URLSearchParams too: appending them to the result
 * by hand produced `.../trial-balance.csv&showZero=false` — a path with no
 * query string — whenever the period was empty (the default), and the server
 * answered 404 "Unknown endpoint."
 */
export function periodQuery(
  from?: string,
  to?: string,
  extra: Record<string, string | boolean> = {},
): string {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  for (const [key, value] of Object.entries(extra)) params.set(key, String(value));
  const suffix = params.toString();
  return suffix ? `?${suffix}` : "";
}

/** `?from=&to=&asAt=` for the custom P&L / balance-sheet endpoints. */
function customReportQuery(
  from?: string,
  to?: string,
  asAt?: string,
  extra: Record<string, string | number> = {},
): string {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (asAt) params.set("asAt", asAt);
  for (const [key, value] of Object.entries(extra)) params.set(key, String(value));
  const suffix = params.toString();
  return suffix ? `?${suffix}` : "";
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/**
 * Routes where a 401 is a *credential* error, not a dead session: a bad
 * password (login) or a wrong current password (change-password). Treating
 * those as an expired session would reload the page and throw away the inline
 * "invalid credentials" message — and on the login page it would loop.
 */
const CREDENTIAL_ROUTES = new Set(["/api/auth/login", "/api/auth/change-password"]);

/**
 * The server keeps sessions in memory (12h TTL, lost on restart) while the
 * browser keeps the token in localStorage, so a stored token can outlive its
 * session. On a 401 from a normal endpoint, drop the dead token and replace the
 * current history entry with the app's own URL: App re-mounts with no token and
 * renders the login page, and `replace` (not assign) keeps the dead page out of
 * the back button.
 */
function endExpiredSession(res: Response, path: string): void {
  if (res.status !== 401 || CREDENTIAL_ROUTES.has(path)) return;
  setToken(null);
  window.location.replace(`${window.location.pathname}${window.location.search}`);
}

async function requestText(path: string): Promise<string> {
  const headers = new Headers();
  const token = getToken();
  if (token) headers.set("authorization", `Bearer ${token}`);
  const res = await fetch(path, { headers });
  endExpiredSession(res, path);
  const text = await res.text();
  if (!res.ok) {
    throw new ApiError(text || res.statusText, res.status);
  }
  return text;
}

async function requestBlob(path: string): Promise<Blob> {
  const headers = new Headers();
  const token = getToken();
  if (token) headers.set("authorization", `Bearer ${token}`);
  const res = await fetch(path, { headers });
  endExpiredSession(res, path);
  if (!res.ok) {
    throw new ApiError((await res.text()) || res.statusText, res.status);
  }
  return res.blob();
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const token = getToken();
  if (token) headers.set("authorization", `Bearer ${token}`);

  const res = await fetch(path, { ...init, headers });
  endExpiredSession(res, path);
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const message = data?.error?.message ?? res.statusText;
    throw new ApiError(message, res.status, data?.error?.code);
  }
  return data as T;
}

export const api = {
  login: (username: string, password: string) =>
    request<{ token: string; user: User }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  accounts: (activeOnly = true) =>
    request<Account[]>(`/api/accounts${activeOnly ? "" : "?activeOnly=false"}`),
  createAccount: (body: {
    accountCode: string;
    accountName: string;
    accountType: AccountType;
    parentAccountId?: number | null;
    openingBalance?: number;
    accountSubtype?: string | null;
  }) => request<Account>("/api/accounts", { method: "POST", body: JSON.stringify(body) }),
  updateAccount: (
    id: number,
    body: {
      accountName: string;
      openingBalance: number;
      parentAccountId?: number | null;
      isActive?: boolean;
    },
  ) => request<Account>(`/api/accounts/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deactivateAccount: (id: number) =>
    request<{ ok: boolean }>(`/api/accounts/${id}/deactivate`, { method: "POST" }),
  /** Hard delete; server refuses any account with postings/links/children. */
  deleteAccount: (id: number) =>
    request<{ ok: boolean }>(`/api/accounts/${id}`, { method: "DELETE" }),
  parties: (opts: { type?: "CUSTOMER" | "SUPPLIER"; search?: string; activeOnly?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (opts.type) params.set("type", opts.type);
    if (opts.search) params.set("search", opts.search);
    if (opts.activeOnly === false) params.set("activeOnly", "false");
    const suffix = params.toString();
    return request<Party[]>(`/api/parties${suffix ? `?${suffix}` : ""}`);
  },
  partyBalances: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return request<PartyBalance[]>(`/api/parties/balances${suffix ? `?${suffix}` : ""}`);
  },
  createParty: (body: {
    name: string;
    partyType: PartyType;
    code?: string | null;
    creditLimit?: number;
    accountId?: number | null;
    phone?: string | null;
    address?: string | null;
    email?: string | null;
    customerCategory?: string | null;
  }) => request<Party>("/api/parties", { method: "POST", body: JSON.stringify(body) }),
  updateParty: (
    id: number,
    body: {
      name: string;
      creditLimit: number;
      accountId?: number | null;
      isActive?: boolean;
      partyType?: PartyType;
      phone?: string | null;
      address?: string | null;
      email?: string | null;
      customerCategory?: string | null;
    },
  ) => request<Party>(`/api/parties/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deactivateParty: (id: number) =>
    request<{ ok: boolean }>(`/api/parties/${id}/deactivate`, { method: "POST" }),
  postPartyOpeningBalances: (
    entries: Array<{ partyId: number; debit?: number; credit?: number }>,
    date?: string,
  ) =>
    request<{
      journalEntryId: number;
      totalDebit: number;
      totalCredit: number;
      partiesUpdated: number;
      openingDate: string;
    }>("/api/parties/opening-balances", {
      method: "POST",
      body: JSON.stringify({ date, entries }),
    }),
  openingBalanceChanges: () =>
    request<OpeningBalanceChange[]>("/api/parties/opening-balances/changes"),
  deleteOpeningBalanceChange: (journalEntryId: number) =>
    request<{ journalEntryId: number; partiesUpdated: number }>(
      `/api/parties/opening-balances/changes/${journalEntryId}`,
      { method: "DELETE" },
    ),
  items: (opts: { search?: string; type?: Item["item_type"]; activeOnly?: boolean; unpriced?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (opts.search) params.set("search", opts.search);
    if (opts.type) params.set("type", opts.type);
    if (opts.activeOnly === false) params.set("activeOnly", "false");
    if (opts.unpriced) params.set("unpriced", "true");
    const suffix = params.toString();
    return request<Item[]>(`/api/items${suffix ? `?${suffix}` : ""}`);
  },
  taxRates: () => request<TaxRate[]>("/api/tax-rates"),
  /** All tags plus their item assignments. */
  itemTags: () =>
    request<{ tags: ItemTag[]; links: { item_id: number; tag_id: number }[] }>(
      "/api/item-tags",
    ),
  createItemTag: (name: string) =>
    request<ItemTag>("/api/item-tags", { method: "POST", body: JSON.stringify({ name }) }),
  updateItemTagItems: (tagId: number, body: { add?: number[]; remove?: number[] }) =>
    request<{ added: number; removed: number }>(`/api/item-tags/${tagId}/items`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** Inventory report as an Excel workbook; same filters as `items()`. */
  inventoryXlsx: (
    opts: {
      search?: string;
      type?: Item["item_type"];
      activeOnly?: boolean;
      stock?: "in" | "zero";
    } = {},
  ) => {
    const params = new URLSearchParams();
    if (opts.search) params.set("search", opts.search);
    if (opts.type) params.set("type", opts.type);
    if (opts.activeOnly === false) params.set("activeOnly", "false");
    if (opts.stock) params.set("stock", opts.stock);
    const suffix = params.toString();
    return requestBlob(`/api/items/export.xlsx${suffix ? `?${suffix}` : ""}`);
  },
  createItem: (body: {
    itemName: string;
    unit?: string;
    itemCode?: string | null;
    notes?: string | null;
    purchasePrice?: number;
    sellingPrice?: number;
    minimumStock?: number;
    maximumStock?: number;
    taxRateId?: number | null;
    itemType?: Item["item_type"];
    categoryId?: number | null;
  }) => request<Item>("/api/items", { method: "POST", body: JSON.stringify(body) }),
  updateItem: (
    id: number,
    body: {
      itemName: string;
      unit: string;
      notes?: string | null;
      purchasePrice: number;
      sellingPrice: number;
      minimumStock: number;
      maximumStock: number;
      taxRateId?: number | null;
      itemType: Item["item_type"];
      categoryId?: number | null;
      isActive?: boolean;
    },
  ) => request<Item>(`/api/items/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deactivateItem: (id: number) =>
    request<{ ok: boolean }>(`/api/items/${id}/deactivate`, { method: "POST" }),
  /** Bulk-set purchase prices on many items (the missing-prices tool). */
  setItemPrices: (items: { id: number; purchasePrice: number }[]) =>
    request<{ updated: number }>("/api/items/prices", {
      method: "PUT",
      body: JSON.stringify({ items }),
    }),
  addOpeningStock: (
    itemId: number,
    body: {
      quantity: number;
      unitCost?: number;
      batchNumber?: string | null;
      expiryDate?: string | null;
      partyId?: number | null;
    },
  ) =>
    request<{
      batchId: number;
      batchNumber: string;
      totalValue: number;
      journalEntryId: number | null;
    }>(`/api/items/${itemId}/opening-stock`, { method: "POST", body: JSON.stringify(body) }),
  /** Set one item's current stock to a counted quantity (adds or removes FIFO). */
  setItemStock: (
    itemId: number,
    body: { quantityOnHand: number; entryDate?: string | null; reason?: string | null },
  ) =>
    request<{
      itemId: number;
      itemName: string;
      before: number;
      after: number;
      delta: number;
      value: number;
      journalEntryId: number | null;
    }>(`/api/items/${itemId}/stock`, { method: "POST", body: JSON.stringify(body) }),
  /** Bulk "fix negative stock": real qty on hand + unit cost, one OPENING entry. */
  setStockValues: (body: {
    entryDate?: string;
    entries: { itemId: number; quantityOnHand: number; unitCost: number }[];
  }) =>
    request<{
      entryId: number;
      journalEntryId: number;
      totalValue: number;
      entries: Array<{
        itemId: number;
        itemName: string;
        addedQuantity: number;
        batchId: number;
        batchNumber: string;
        value: number;
      }>;
    }>("/api/items/stock-values", { method: "POST", body: JSON.stringify(body) }),
  /** Saved stock-value corrections, newest first. */
  stockValues: () => request<StockValueEntry[]>("/api/items/stock-values"),
  /** Undo a correction; blocked once its stock has moved. */
  reverseStockValues: (id: number) =>
    request<{ ok: boolean }>(`/api/items/stock-values/${id}`, { method: "DELETE" }),
  /** Production/packing runs that consumed each item, oldest first. */
  consumptionHistory: () => request<ItemConsumption[]>("/api/items/consumption"),
  /** Reversible stock-ledger resets (a snapshot is taken before each one). */
  stockLedgerResets: () => request<StockLedgerReset[]>("/api/stock-ledger/resets"),
  zeroStockLedger: (reason?: string | null) =>
    request<{
      resetId: number;
      batchCount: number;
      totalQuantity: number;
      totalValue: number;
      snapshotFile: string | null;
      snapshotPath: string;
    }>("/api/stock-ledger/zero", {
      method: "POST",
      body: JSON.stringify({ reason: reason ?? null }),
    }),
  restoreStockLedger: (id: number) =>
    request<{ resetId: number; batchCount: number; restoredAt: string }>(
      `/api/stock-ledger/resets/${id}/restore`,
      { method: "POST" },
    ),
  salesInvoices: (search?: string, all?: boolean) => {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    if (all) params.set("all", "1");
    const qs = params.toString();
    return request<SalesInvoice[]>(`/api/sales-invoices${qs ? `?${qs}` : ""}`);
  },
  salesInvoice: (id: number) =>
    request<{ invoice: SalesInvoice; items: Record<string, unknown>[]; stockApplied: boolean }>(
      `/api/sales-invoices/${id}`,
    ),
  createSalesInvoice: (body: CreateSalesInvoiceRequest) =>
    request<CreatedSalesInvoice>("/api/sales-invoices", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateSalesInvoice: (id: number, body: CreateSalesInvoiceRequest) =>
    request<CreatedSalesInvoice>(`/api/sales-invoices/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteSalesInvoice: (id: number) =>
    request<{ ok: boolean }>(`/api/sales-invoices/${id}`, { method: "DELETE" }),
  purchaseInvoices: (search?: string, all?: boolean) => {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    if (all) params.set("all", "1");
    const qs = params.toString();
    return request<PurchaseInvoice[]>(`/api/purchase-invoices${qs ? `?${qs}` : ""}`);
  },
  purchaseInvoice: (id: number) =>
    request<{ invoice: PurchaseInvoice; items: Record<string, unknown>[] }>(
      `/api/purchase-invoices/${id}`,
    ),
  createPurchaseInvoice: (body: CreatePurchaseInvoiceRequest) =>
    request<CreatedPurchaseInvoice>("/api/purchase-invoices", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updatePurchaseInvoice: (id: number, body: CreatePurchaseInvoiceRequest) =>
    request<CreatedPurchaseInvoice>(`/api/purchase-invoices/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deletePurchaseInvoice: (id: number) =>
    request<{ ok: boolean }>(`/api/purchase-invoices/${id}`, { method: "DELETE" }),
  bankerPayments: () => request<BankerPayment[]>("/api/banker-payments"),
  createBankerPayment: (body: {
    direction: BankerPaymentDirection;
    date: string;
    counterparty: string;
    amount: number;
    notes?: string | null;
  }) =>
    request<BankerPayment>("/api/banker-payments", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteBankerPayment: (id: number) =>
    request<{ ok: boolean }>(`/api/banker-payments/${id}`, { method: "DELETE" }),
  payments: () => request<Payment[]>("/api/payments"),
  receipts: () => request<Receipt[]>("/api/receipts"),
  paySupplier: (body: {
    supplierId: number;
    amount: number;
    paymentDate: string;
    paymentMethod: SettlementMethod;
    bankAccountId?: number | null;
    notes?: string | null;
    /** Links the payment to an invoice so its paid_amount moves. */
    purchaseInvoiceId?: number | null;
  }) =>
    request<PaymentResult>("/api/payments", { method: "POST", body: JSON.stringify(body) }),
  receivePayment: (body: {
    customerId: number;
    amount: number;
    paymentDate: string;
    paymentMethod: SettlementMethod;
    bankAccountId?: number | null;
    notes?: string | null;
    /** Links the receipt to an invoice so its paid_amount moves. */
    salesInvoiceId?: number | null;
  }) =>
    request<PaymentResult>("/api/receipts", { method: "POST", body: JSON.stringify(body) }),
  updatePayment: (
    id: number,
    body: {
      supplierId: number;
      amount: number;
      paymentDate: string;
      paymentMethod: SettlementMethod;
      bankAccountId?: number | null;
      notes?: string | null;
    },
  ) =>
    request<PaymentResult>(`/api/payments/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deletePayment: (id: number) =>
    request<{ ok: boolean }>(`/api/payments/${id}`, { method: "DELETE" }),
  updateReceipt: (
    id: number,
    body: {
      customerId: number;
      amount: number;
      paymentDate: string;
      paymentMethod: SettlementMethod;
      bankAccountId?: number | null;
      notes?: string | null;
    },
  ) =>
    request<PaymentResult>(`/api/receipts/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteReceipt: (id: number) =>
    request<{ ok: boolean }>(`/api/receipts/${id}`, { method: "DELETE" }),
  /** Receipts/payments attached to an invoice, for the delete dialog. */
  invoicePayments: (kind: "sales" | "purchase", id: number) =>
    request<Array<Record<string, unknown>>>(
      `/api/${kind}-invoices/${id}/payments`,
    ),
  salesReturns: () => request<Record<string, unknown>[]>("/api/sales-returns"),
  createSalesReturn: (body: ReturnBody) =>
    request<{ id: number; returnNumber: string; totalAmount: number }>("/api/sales-returns", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  salesReturn: (id: number) =>
    request<{ return: Record<string, unknown>; items: Record<string, unknown>[] }>(
      `/api/sales-returns/${id}`,
    ),
  updateSalesReturn: (id: number, body: ReturnBody) =>
    request<{ id: number; returnNumber: string; totalAmount: number }>(`/api/sales-returns/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteSalesReturn: (id: number) =>
    request<{ ok: boolean }>(`/api/sales-returns/${id}`, { method: "DELETE" }),
  purchaseReturns: () => request<Record<string, unknown>[]>("/api/purchase-returns"),
  createPurchaseReturn: (body: ReturnBody) =>
    request<{ id: number; returnNumber: string; totalAmount: number }>("/api/purchase-returns", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  purchaseReturn: (id: number) =>
    request<{ return: Record<string, unknown>; items: Record<string, unknown>[] }>(
      `/api/purchase-returns/${id}`,
    ),
  updatePurchaseReturn: (id: number, body: ReturnBody) =>
    request<{ id: number; returnNumber: string; totalAmount: number }>(
      `/api/purchase-returns/${id}`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  deletePurchaseReturn: (id: number) =>
    request<{ ok: boolean }>(`/api/purchase-returns/${id}`, { method: "DELETE" }),
  bankAccounts: () => request<BankAccount[]>("/api/bank-accounts"),
  createBankAccount: (body: {
    bankName: string;
    accountTitle: string;
    accountNumber: string;
    openingBalance?: number;
  }) => request<BankAccount>("/api/bank-accounts", { method: "POST", body: JSON.stringify(body) }),
  bankTransactions: () => request<BankTransaction[]>("/api/bank-transactions"),
  deposit: (body: { bankAccountId: number; amount: number; date: string }) =>
    request<{ id: number }>("/api/bank-transactions/deposit", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  withdraw: (body: { bankAccountId: number; amount: number; date: string }) =>
    request<{ id: number }>("/api/bank-transactions/withdraw", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateBankTransaction: (
    id: number,
    body: {
      type: "DEPOSIT" | "WITHDRAWAL";
      bankAccountId: number;
      amount: number;
      date: string;
      referenceNo?: string | null;
      notes?: string | null;
    },
  ) =>
    request<{ id: number }>(`/api/bank-transactions/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteBankTransaction: (id: number) =>
    request<{ ok: boolean }>(`/api/bank-transactions/${id}`, { method: "DELETE" }),
  cheques: (status?: string) =>
    request<Cheque[]>(`/api/cheques${status ? `?status=${status}` : ""}`),
  issueCheque: (body: {
    bankAccountId: number;
    chequeNumber: string;
    amount: number;
    chequeDate: string;
    partyId?: number;
  }) => request<Cheque>("/api/cheques/issue", { method: "POST", body: JSON.stringify(body) }),
  receiveCheque: (body: {
    bankAccountId: number;
    chequeNumber: string;
    amount: number;
    chequeDate: string;
    partyId?: number;
  }) => request<Cheque>("/api/cheques/receive", { method: "POST", body: JSON.stringify(body) }),
  clearCheque: (id: number) =>
    request<{ journalEntryId: number }>(`/api/cheques/${id}/clear`, { method: "POST" }),
  bounceCheque: (id: number) =>
    request<{ status: string }>(`/api/cheques/${id}/bounce`, { method: "POST" }),
  updateCheque: (
    id: number,
    body: {
      bankAccountId: number;
      chequeNumber: string;
      amount: number;
      chequeDate: string;
      partyId?: number | null;
      notes?: string | null;
    },
  ) => request<Cheque>(`/api/cheques/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteCheque: (id: number) =>
    request<{ ok: boolean }>(`/api/cheques/${id}`, { method: "DELETE" }),
  cancelCheque: (id: number) =>
    request<{ ok: boolean }>(`/api/cheques/${id}/cancel`, { method: "POST" }),
  expenses: () => request<Expense[]>("/api/expenses"),
  createExpense: (body: {
    accountId?: number | null;
    expenseDate: string;
    amount: number;
    paymentMethod: SettlementMethod;
    payLater?: boolean;
    partyId?: number | null;
    dueDate?: string | null;
    bankAccountId?: number | null;
    description?: string | null;
  }) => request<ExpenseResult>("/api/expenses", { method: "POST", body: JSON.stringify(body) }),
  payExpense: (
    id: number,
    body: {
      paymentMethod: SettlementMethod;
      paymentDate?: string;
      bankAccountId?: number | null;
    },
  ) =>
    request<ExpenseResult>(`/api/expenses/${id}/pay`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateExpense: (
    id: number,
    body: {
      accountId?: number | null;
      expenseDate: string;
      amount: number;
      paymentMethod: SettlementMethod;
      partyId?: number | null;
      dueDate?: string | null;
      bankAccountId?: number | null;
      description?: string | null;
    },
  ) =>
    request<ExpenseResult>(`/api/expenses/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteExpense: (id: number) =>
    request<{ ok: boolean }>(`/api/expenses/${id}`, { method: "DELETE" }),
  deleteExpenseSettlement: (id: number) =>
    request<{ ok: boolean }>(`/api/expenses/${id}/settlement`, { method: "DELETE" }),
  journalEntries: (params?: { from?: string; to?: string }) => {
    const query = new URLSearchParams();
    if (params?.from) query.set("from", params.from);
    if (params?.to) query.set("to", params.to);
    const suffix = query.toString();
    return request<ManualJournalEntry[]>(`/api/journal-entries${suffix ? `?${suffix}` : ""}`);
  },
  journalEntry: (id: number) =>
    request<JournalEntryDetail>(`/api/journal-entries/journal_entries/${id}`),
  createJournalEntry: (body: {
    entryDate: string;
    narration?: string | null;
    referenceNo?: string | null;
    voucherNumber?: string | null;
    lines: Array<{
      accountId: number;
      partyId?: number | null;
      description?: string | null;
      debit?: number;
      credit?: number;
    }>;
  }) =>
    request<JournalEntryResult>("/api/journal-entries", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  reverseJournalEntry: (id: number, body: { reversalDate?: string; narration?: string | null }) =>
    request<JournalEntryResult>(`/api/journal-entries/${id}/reverse`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteJournalEntry: (id: number) =>
    request<{ ok: boolean }>(`/api/journal-entries/${id}`, { method: "DELETE" }),
  /** Rewrite an existing manual voucher; the voucher number is kept. */
  updateJournalEntry: (
    id: number,
    body: {
      entryDate: string;
      narration?: string | null;
      referenceNo?: string | null;
      lines: Array<{
        accountId: number;
        partyId?: number | null;
        description?: string | null;
        debit?: number;
        credit?: number;
      }>;
    },
  ) =>
    request<JournalEntryResult>(`/api/journal-entries/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  journalVoucherPdf: (id: number) =>
    requestBlob(`/api/journal-entries/${id}/export.pdf`),
  boms: (activeOnly = true) =>
    request<Bom[]>(`/api/boms${activeOnly ? "" : "?activeOnly=false"}`),
  bom: (id: number) =>
    request<{ bom: Bom; components: BomComponent[] }>(`/api/boms/${id}`),
  createBom: (body: {
    finishedItemId?: number | null;
    outputQuantity: number;
    bomName?: string | null;
    components: { componentItemId: number; quantityRequired: number; wastagePercent?: number }[];
  }) => request<{ id: number; bomName: string; finishedItemId: number }>("/api/boms", { method: "POST", body: JSON.stringify(body) }),
  updateBom: (
    id: number,
    body: {
      finishedItemId?: number | null;
      outputQuantity: number;
      components: { componentItemId: number; quantityRequired: number; wastagePercent?: number }[];
      bomName?: string | null;
      notes?: string | null;
      isActive?: boolean;
    },
  ) =>
    request<{ id: number; bomName: string }>(`/api/boms/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteBom: (id: number) =>
    request<{ ok: boolean }>(`/api/boms/${id}`, { method: "DELETE" }),
  productionOrders: () => request<ProductionOrder[]>("/api/production-orders"),
  productionOrder: (id: number) =>
    request<{
      order: ProductionOrder;
      consumptions: ConsumptionLine[];
      components: OrderComponent[];
    }>(`/api/production-orders/${id}`),
  createProductionOrder: (body: {
    /** Omit for a manual run, which saves a per-unit BOM from `components`. */
    bomId?: number | null;
    plannedQuantity: number;
    manufacturingDate: string;
    orderNumber?: string;
    bomName?: string | null;
    components?: {
      componentItemId: number;
      quantityRequired: number;
      wastagePercent?: number;
    }[] | null;
  }) =>
    request<{ id: number; orderNumber: string; bomId: number; finishedItemId: number }>(
      "/api/production-orders",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  startProduction: (id: number) =>
    request<{ status: string }>(`/api/production-orders/${id}/start`, { method: "POST" }),
  updateProductionOrder: (
    id: number,
    body: {
      /** Omit for a manual run, which saves a new per-unit BOM from `components`. */
      bomId?: number | null;
      plannedQuantity: number;
      manufacturingDate: string;
      expiryDate?: string | null;
      notes?: string | null;
      bomName?: string | null;
      components?: {
        componentItemId: number;
        quantityRequired: number;
        wastagePercent?: number;
      }[] | null;
    },
  ) =>
    request<{ ok: boolean }>(`/api/production-orders/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  /** Header-only edit on any status; stock and the journal are untouched. */
  updateProductionOrderHeader: (
    id: number,
    body: {
      orderNumber?: string | null;
      manufacturingDate: string;
      expiryDate?: string | null;
      notes?: string | null;
    },
  ) =>
    request<{ ok: boolean }>(`/api/production-orders/${id}/header`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteProductionOrder: (id: number) =>
    request<{ ok: boolean }>(`/api/production-orders/${id}`, { method: "DELETE" }),
  produceProduction: (id: number, body: {
    actualQuantity: number;
    wastageQuantity?: number;
    outputBatchNumber?: string;
  }) =>
    request<{ id: number; productionCost: number; outputBatchNumber: string }>(
      `/api/production-orders/${id}/produce`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  reopenProduction: (id: number, body: { force?: boolean } = {}) =>
    request<{ status: string }>(`/api/production-orders/${id}/reopen`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  packingOrders: () => request<PackingOrder[]>("/api/packing-orders"),
  packingOrder: (id: number) =>
    request<{
      order: PackingOrder;
      consumptions: ConsumptionLine[];
      components: OrderComponent[];
    }>(`/api/packing-orders/${id}`),
  createPackingOrder: (body: {
    /** Omit for a manual run, which saves a per-unit BOM from the totals. */
    bomId?: number | null;
    plannedQuantity: number;
    manufacturingDate: string;
    orderNumber?: string;
    packingBomName?: string | null;
    outputItemId?: number | null;
    unpackedItemId?: number | null;
    unpackedQuantity?: number | null;
    materials?: {
      componentItemId: number;
      quantityRequired: number;
      wastagePercent?: number;
    }[] | null;
    /** The run's own recipe (per output unit), kept on the order. */
    components?: {
      componentItemId: number;
      quantityRequired: number;
      wastagePercent?: number;
    }[] | null;
  }) =>
    request<{ id: number; orderNumber: string; bomId: number; outputItemId: number }>(
      "/api/packing-orders",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  startPacking: (id: number) =>
    request<{ status: string }>(`/api/packing-orders/${id}/start`, { method: "POST" }),
  updatePackingOrder: (
    id: number,
    body: {
      /** Omit for a manual run, which saves a new per-unit BOM from the totals. */
      bomId?: number | null;
      plannedQuantity: number;
      manufacturingDate: string;
      expiryDate?: string | null;
      notes?: string | null;
      packingBomName?: string | null;
      outputItemId?: number | null;
      unpackedItemId?: number | null;
      unpackedQuantity?: number | null;
      materials?: {
        componentItemId: number;
        quantityRequired: number;
        wastagePercent?: number;
      }[] | null;
      /** The run's own recipe (per output unit), kept on the order. */
      components?: {
        componentItemId: number;
        quantityRequired: number;
        wastagePercent?: number;
      }[] | null;
    },
  ) =>
    request<{ ok: boolean }>(`/api/packing-orders/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  /** Header-only edit on any status; stock and the journal are untouched. */
  updatePackingOrderHeader: (
    id: number,
    body: {
      orderNumber?: string | null;
      manufacturingDate: string;
      expiryDate?: string | null;
      notes?: string | null;
    },
  ) =>
    request<{ ok: boolean }>(`/api/packing-orders/${id}/header`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deletePackingOrder: (id: number) =>
    request<{ ok: boolean }>(`/api/packing-orders/${id}`, { method: "DELETE" }),
  packPackingOrder: (id: number, body: {
    units?: number;
    unpackedQuantity?: number;
    outputBatchNumber?: string;
    materials?: { itemId: number; quantity: number }[];
  }) =>
    request<{ id: number; productionCost: number; outputBatchNumber: string }>(
      `/api/packing-orders/${id}/pack`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  reopenPacking: (id: number, body: { force?: boolean } = {}) =>
    request<{ status: string }>(`/api/packing-orders/${id}/reopen`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  trialBalance: (from?: string, to?: string) =>
    request<TrialBalance>(`/api/reports/trial-balance${periodQuery(from, to)}`),
  profitAndLoss: (from?: string, to?: string) =>
    request<ProfitAndLoss>(`/api/reports/profit-and-loss${periodQuery(from, to)}`),
  balanceSheet: (asAt?: string) =>
    request<BalanceSheet>(
      `/api/reports/balance-sheet${asAt ? `?asAt=${encodeURIComponent(asAt)}` : ""}`,
    ),
  customReport: (kind: CustomReportKind, from?: string, to?: string, asAt?: string) =>
    request<CustomReport>(
      `/api/reports/custom/${kind.toLowerCase()}${customReportQuery(from, to, asAt)}`,
    ),
  /** All five reports the reports page shows, in one round trip. */
  reportsBundle: (from?: string, to?: string, asAt?: string) =>
    request<ReportsBundle>(`/api/reports/all${customReportQuery(from, to, asAt)}`),
  saveCustomReport: (kind: CustomReportKind, headings: CustomHeading[]) =>
    request<{ headings: CustomHeading[] }>(`/api/reports/custom/${kind.toLowerCase()}`, {
      method: "PUT",
      body: JSON.stringify({ headings }),
    }),
  partyLedger: (partyId: number, from?: string, to?: string) => {
    const params = new URLSearchParams({ partyId: String(partyId) });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return request<LedgerEntry[]>(`/api/reports/party-ledger?${params.toString()}`);
  },
  /** The sub-ledger behind one CoA group (level 3) or leaf (level 4). */
  accountLedger: (accountId: number, from?: string, to?: string) => {
    const params = new URLSearchParams({ accountId: String(accountId) });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return request<AccountLedger>(`/api/reports/account-ledger?${params.toString()}`);
  },
  materialsConsumption: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return request<MaterialsConsumption>(`/api/reports/materials-consumption${suffix ? `?${suffix}` : ""}`);
  },
  /** Consumed material grouped by item tag (RM and PM), with an untagged bucket. */
  consumptionByTag: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return request<TagConsumption>(`/api/reports/consumption-by-tag${suffix ? `?${suffix}` : ""}`);
  },
  cashBook: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return request<LedgerEntry[]>(`/api/reports/cash-book${suffix ? `?${suffix}` : ""}`);
  },
  customerRecovery: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return request<CustomerRecoveryResult>(
      `/api/reports/customer-recovery${suffix ? `?${suffix}` : ""}`,
    );
  },
  expenseReport: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return request<ExpenseReportResult>(`/api/reports/expenses${suffix ? `?${suffix}` : ""}`);
  },
  /** Manual JVs of a period, summed per account head. */
  journalVoucherReport: (from?: string, to?: string) =>
    request<JournalVoucherReportResult>(
      `/api/reports/journal-vouchers${periodQuery(from, to)}`,
    ),
  partyLedgerAll: (from?: string, to?: string, showOpening = false, type?: PartyType) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (showOpening) params.set("showOpening", "1");
    if (type) params.set("type", type);
    const suffix = params.toString();
    return request<AllPartyLedgers>(`/api/reports/party-ledger-all${suffix ? `?${suffix}` : ""}`);
  },
  partyProductSales: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return request<PartyProductSales>(
      `/api/reports/party-product-sales${suffix ? `?${suffix}` : ""}`,
    );
  },
  partyProductPurchases: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return request<PartyProductSales>(
      `/api/reports/party-product-purchases${suffix ? `?${suffix}` : ""}`,
    );
  },
  trialBalanceCsv: (
    from?: string,
    to?: string,
    showUnpriced = false,
    showZero = false,
  ) =>
    requestText(
      `/api/reports/trial-balance.csv${periodQuery(from, to, { showUnpriced, showZero })}`,
    ),
  exportAllCsv: (
    from?: string,
    to?: string,
    showUnpriced = false,
    showZero = false,
  ) =>
    requestText(
      `/api/reports/export-all.csv${periodQuery(from, to, { showUnpriced, showZero })}`,
    ),

  // --- Excel (.xlsx) exports of the same reports ------------------------
  trialBalanceXlsx: (
    from?: string,
    to?: string,
    showUnpriced = false,
  ) =>
    requestBlob(
      `/api/reports/trial-balance.xlsx${periodQuery(from, to, { showUnpriced })}`,
    ),
  profitAndLossXlsx: (from?: string, to?: string) =>
    requestBlob(`/api/reports/profit-and-loss.xlsx${periodQuery(from, to)}`),
  productionPackingXlsx: (from?: string, to?: string) =>
    requestBlob(`/api/reports/production-packing.xlsx${periodQuery(from, to)}`),
  consumptionByTagXlsx: (from?: string, to?: string) =>
    requestBlob(`/api/reports/consumption-by-tag.xlsx${periodQuery(from, to)}`),
  bomsXlsx: () => requestBlob("/api/reports/boms.xlsx"),
  exportAllXlsx: (
    from?: string,
    to?: string,
    showUnpriced = false,
    showZero = false,
  ) =>
    requestBlob(
      `/api/reports/export-all.xlsx${periodQuery(from, to, { showUnpriced, showZero })}`,
    ),
  balanceSheetXlsx: (asAt?: string) =>
    requestBlob(
      `/api/reports/balance-sheet.xlsx${asAt ? `?asAt=${encodeURIComponent(asAt)}` : ""}`,
    ),
  customReportCsv: (
    kind: CustomReportKind,
    from?: string,
    to?: string,
    asAt?: string,
    detail = true,
  ) =>
    requestText(
      `/api/reports/custom/${kind.toLowerCase()}.csv${customReportQuery(
        from,
        to,
        asAt,
        detail ? {} : { detail: 0 },
      )}`,
    ),
  customReportXlsx: (
    kind: CustomReportKind,
    from?: string,
    to?: string,
    asAt?: string,
    detail = true,
  ) =>
    requestBlob(
      `/api/reports/custom/${kind.toLowerCase()}.xlsx${customReportQuery(
        from,
        to,
        asAt,
        detail ? {} : { detail: 0 },
      )}`,
    ),
  cashBookXlsx: (from?: string, to?: string) =>
    requestBlob(`/api/reports/cash-book.xlsx${periodQuery(from, to)}`),
  customerRecoveryXlsx: (from?: string, to?: string) =>
    requestBlob(`/api/reports/customer-recovery.xlsx${periodQuery(from, to)}`),
  expenseReportXlsx: (from?: string, to?: string) =>
    requestBlob(`/api/reports/expenses.xlsx${periodQuery(from, to)}`),
  notesXlsx: (from?: string, to?: string, kind: CustomReportKind = "PL", asAt?: string) =>
    requestBlob(
      `/api/reports/notes.xlsx${customReportQuery(
        from,
        to,
        asAt,
        kind === "BS" ? { kind: "bs" } : {},
      )}`,
    ),
  partyLedgerXlsx: (partyId: number, from?: string, to?: string) => {
    const params = new URLSearchParams({ partyId: String(partyId) });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return requestBlob(`/api/reports/party-ledger.xlsx?${params.toString()}`);
  },
  accountLedgerXlsx: (accountId: number, from?: string, to?: string) => {
    const params = new URLSearchParams({ accountId: String(accountId) });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return requestBlob(`/api/reports/account-ledger.xlsx?${params.toString()}`);
  },
  partyLedgerAllXlsx: (from?: string, to?: string, showOpening = false, type?: PartyType) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (showOpening) params.set("showOpening", "1");
    if (type) params.set("type", type);
    const suffix = params.toString();
    return requestBlob(`/api/reports/party-ledger-all.xlsx${suffix ? `?${suffix}` : ""}`);
  },
  partyBalancesXlsx: (kind: "payables" | "receivables", from?: string, to?: string) => {
    const params = new URLSearchParams({ kind });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return requestBlob(`/api/reports/party-balances.xlsx?${params.toString()}`);
  },
  partyProductSalesXlsx: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return requestBlob(
      `/api/reports/party-product-sales.xlsx${suffix ? `?${suffix}` : ""}`,
    );
  },
  partyProductPurchasesXlsx: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.toString();
    return requestBlob(
      `/api/reports/party-product-purchases.xlsx${suffix ? `?${suffix}` : ""}`,
    );
  },

  /** The Chart of Accounts as a printable PDF (accounts by type + parties). */
  chartOfAccountsPdf: () => requestBlob("/api/reports/chart-of-accounts.pdf"),

  dashboard: () => request<DashboardData>("/api/dashboard"),

  // --- fixed assets -----------------------------------------------------
  assets: () => request<Asset[]>("/api/assets"),
  assetCodes: () => request<Array<{ code: string; label: string }>>("/api/asset-codes"),
  createAsset: (body: {
    assetName: string;
    assetCode: string;
    amount: number;
    purchaseDate: string;
    paymentType?: "CREDIT" | "CASH" | "BANK" | "CHEQUE";
    classification?: "CURRENT" | "NON_CURRENT";
    supplierId?: number | null;
    dueDate?: string | null;
    notes?: string | null;
  }) => request<Asset>("/api/assets", { method: "POST", body: JSON.stringify(body) }),
  updateAsset: (
    id: number,
    body: {
      assetName: string;
      amount: number;
      purchaseDate: string;
      paymentType?: "CREDIT" | "CASH" | "BANK" | "CHEQUE";
      classification?: "CURRENT" | "NON_CURRENT";
      supplierId?: number | null;
      dueDate?: string | null;
      notes?: string | null;
    },
  ) => request<Asset>(`/api/assets/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  deleteAsset: (id: number) =>
    request<{ ok: boolean }>(`/api/assets/${id}`, { method: "DELETE" }),
  disposeAsset: (
    id: number,
    body: { disposeDate: string; proceeds?: number; notes?: string | null },
  ) =>
    request<{ journalEntryId: number; gainLoss: number }>(`/api/assets/${id}/dispose`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // --- audit / restore -------------------------------------------------
  deletedRecords: () => request<DeletedRecord[]>("/api/audit/deleted"),
  restoreRecord: (id: number) =>
    request<{ table: string; id: number }>(`/api/audit/${id}/restore`, { method: "POST" }),

  // --- administration: users, roles, settings -------------------------
  users: () => request<UserRow[]>("/api/users"),
  roles: () => request<Role[]>("/api/roles"),
  createUser: (body: {
    username: string;
    fullName: string;
    password: string;
    roleName: string;
    email?: string | null;
    isActive?: boolean;
  }) => request<UserRow>("/api/users", { method: "POST", body: JSON.stringify(body) }),
  updateUser: (
    id: number,
    body: {
      fullName: string;
      roleName: string;
      isActive: boolean;
      email?: string | null;
      password?: string | null;
    },
  ) => request<UserRow>(`/api/users/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  resetUserPassword: (id: number, newPassword: string) =>
    request<{ ok: boolean }>(`/api/users/${id}/reset-password`, {
      method: "POST",
      body: JSON.stringify({ newPassword }),
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  settings: () => request<SettingsGroups>("/api/settings"),
  shortcuts: () => request<ShortcutEntry[]>("/api/settings/shortcuts"),
  updateShortcut: (actionId: string, sequence: string) =>
    request<ShortcutEntry>(`/api/settings/shortcuts/${encodeURIComponent(actionId)}`, {
      method: "PUT",
      body: JSON.stringify({ sequence }),
    }),
  resetShortcut: (actionId: string) =>
    request<ShortcutEntry>(`/api/settings/shortcuts/${encodeURIComponent(actionId)}`, {
      method: "DELETE",
    }),
  resetAllShortcuts: () =>
    request<{ removed: number }>("/api/settings/shortcuts", { method: "DELETE" }),
  databaseInfo: () => request<DatabaseInfo>("/api/settings/database"),
  dbCurrent: () => request<DbCurrent>("/api/db/current"),
  /**
   * Load a local .db file as the active database. Sent as the raw body so no
   * multipart parser is needed; the filename travels in a header. The server
   * rebuilds its stack and drops all sessions, so the caller signs in again.
   */
  swapDatabase: async (file: File): Promise<{ ok: boolean; label: string }> => {
    const headers = new Headers({
      "content-type": "application/octet-stream",
      "x-db-filename": file.name,
    });
    const token = getToken();
    if (token) headers.set("authorization", `Bearer ${token}`);
    const res = await fetch("/api/db/swap", { method: "POST", headers, body: file });
    endExpiredSession(res, "/api/db/swap");
    const text = await res.text();
    const data = text ? (JSON.parse(text) as { ok?: boolean; label?: string; error?: { message?: string; code?: string } }) : null;
    if (!res.ok) {
      throw new ApiError(data?.error?.message ?? res.statusText, res.status, data?.error?.code);
    }
    return { ok: Boolean(data?.ok), label: data?.label ?? file.name };
  },
  resetDatabase: () => request<{ ok: boolean }>("/api/db/swap/reset", { method: "POST" }),

  // --- backups ----------------------------------------------------------
  backupStatus: () => request<BackupStatus>("/api/backup/status"),
  runBackup: () =>
    request<{ file: string; bytes: number; createdAt: string }>("/api/backup", { method: "POST" }),
  downloadBackup: (file: string) =>
    requestBlob(`/api/backups/${encodeURIComponent(file)}/download`),
  mirrorStatus: () => request<MirrorStatus>("/api/backup/mirror"),
  syncMirror: () => request<MirrorStatus>("/api/backup/mirror", { method: "POST" }),
  downloadMirror: () => requestBlob("/api/backup/mirror/download"),
  replicaStatus: () => request<ReplicaStatus>("/api/backup/replica"),
  pushReplica: () => request<ReplicaStatus>("/api/backup/replica/push", { method: "POST" }),
  saveSettings: (group: string, settings: Record<string, unknown>) =>
    request<Record<string, unknown>>("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ group, settings }),
    }),
};
