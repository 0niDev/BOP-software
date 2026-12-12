import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { SqlDatabase } from "../db/types.js";
import { env } from "../env.js";
import {
  AppError,
  ConfigurationError,
  TooManyRequestsError,
  UnauthorizedError,
  ValidationError,
} from "../domain/errors.js";
import { isoDateSchema, optionalIsoDateSchema, validateIsoDate } from "../domain/dateValidation.js";
import { AccountingService } from "../services/accountingService.js";
import { AccountService } from "../services/accountService.js";
import {
  CustomReportService,
  MAX_CUSTOM_HEADINGS,
  type CustomReportKind,
} from "../services/customReportService.js";
import { buildReportsBundle } from "../services/reportBundle.js";
import { AssetService } from "../services/assetService.js";
import { BackupService } from "../services/backupService.js";
import { AuthService } from "../services/authService.js";
import { DashboardService } from "../services/dashboardService.js";
import { ItemService } from "../services/itemService.js";
import { PartyService } from "../services/partyService.js";
import { BankerPaymentService } from "../services/bankerPaymentService.js";
import { BankingService } from "../services/bankingService.js";
import { ExpenseService } from "../services/expenseService.js";
import { ManufacturingService } from "../services/manufacturingService.js";
import { PaymentService } from "../services/paymentService.js";
import { PurchaseInvoiceService } from "../services/purchaseInvoiceService.js";
import { RestoreService } from "../services/restoreService.js";
import { ReturnsService } from "../services/returnsService.js";
import { ReportPdf, PDF_MIME } from "../services/reportPdf.js";
import { ReportService } from "../services/reportService.js";
import { ReportXlsx, SHEET_MIME } from "../services/reportXlsx.js";
import { SalesInvoiceService } from "../services/salesInvoiceService.js";
import { SettingsService } from "../services/settingsService.js";
import { StockLedgerService } from "../services/stockLedgerService.js";
import type { MirrorService } from "../services/mirrorService.js";
import type { ReplicaService } from "../services/replicaService.js";
import { UserService } from "../services/userService.js";

/** Minimal in-memory session store. Replace with JWT/DB sessions later. */
interface Session {
  userId: number;
  username: string;
  roleName: string | null;
  expiresAt: number;
}
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ValidationError("Invalid request payload.", result.error.issues);
  }
  return result.data;
}

const returnSchema = z.object({
  partyId: z.coerce.number().int().positive(),
  returnDate: isoDateSchema,
  returnNumber: z.string().nullish(),
  notes: z.string().nullish(),
  items: z
    .array(
      z.object({
        itemId: z.coerce.number().int().positive(),
        quantity: z.coerce.number().positive(),
        unitCost: z.coerce.number().nonnegative(),
        destination: z.enum(["INVENTORY", "WASTE"]).optional(),
      }),
    )
    .min(1),
});

/**
 * Lifecycle hook for loading an uploaded database file. Implemented by the
 * server process (`index.ts`), which owns closing the old connection, pointer
 * swap and rebuilding the stack — app.ts only validates the HTTP request.
 */
export interface DatabaseSwapper {
  available: boolean;
  current(): { engine: string; location: string; label: string | null };
  swap(
    bytes: Buffer,
    filename: string,
  ): Promise<{ ok: true; label: string }>;
  /** Return to the real database, discarding the uploaded one. */
  reset(): Promise<{ ok: true }>;
}

export interface AppOptions {
  /** Database engine name, so the backup routes know whether snapshots apply. */
  engine?: string;
  /** Where snapshots are written. */
  backupDir?: string;
  /** Extra desktop copy of every snapshot; null keeps it off (tests). */
  desktopDir?: string | null;
  /** Live local copy; when absent the mirror routes report it as unavailable. */
  mirror?: MirrorService;
  /** Cloud replica push; when absent the replica routes report it as unavailable. */
  replica?: ReplicaService;
  /** Hot-swap of an uploaded local database; absent under the hosted engine. */
  swapper?: DatabaseSwapper;
  /**
   * Directory of a built client (`index.html` + `assets/`). When given *and* the
   * build is actually present, this process also serves the SPA — the
   * single-process production deployment. Left undefined, the app is API-only.
   */
  clientDir?: string | null;
}

export function createApp(
  db: SqlDatabase,
  companyId = 1,
  options: AppOptions = {},
): express.Express {
  const app = express();
  const sessions = new Map<string, Session>();

  const auth = new AuthService(db);
  const accounts = new AccountService(db, companyId);
  const parties = new PartyService(db, companyId);
  const items = new ItemService(db, companyId);
  const stockLedger = new StockLedgerService(db, companyId);
  const sales = new SalesInvoiceService(db, companyId);
  const purchases = new PurchaseInvoiceService(db, companyId);
  const payments = new PaymentService(db, companyId);
  const manufacturing = new ManufacturingService(db, companyId);
  const expenses = new ExpenseService(db, companyId);
  const banking = new BankingService(db, companyId);
  const bankerPayments = new BankerPaymentService(db, companyId);
  const returns = new ReturnsService(db, companyId);
  const accounting = new AccountingService(db, companyId);
  const reports = new ReportService(db, companyId);
  const customReports = new CustomReportService(db, companyId);
  const reportXlsx = new ReportXlsx(db, companyId);
  const reportPdf = new ReportPdf(db, companyId);
  const users = new UserService(db);
  const settings = new SettingsService(db, companyId);
  const dashboard = new DashboardService(db, companyId);
  const assets = new AssetService(db, companyId);
  const restore = new RestoreService(db, companyId);
  const backups = new BackupService(
    db,
    options.engine ?? env.dbEngine,
    options.backupDir ?? env.backupDir,
    0,
    options.desktopDir ?? env.desktopDir,
    env.dbName,
  );

  // Same-origin requests (the built client) send no cross-origin header and are
  // unaffected; these only decide whether a *foreign* origin may read responses.
  app.use(
    cors({
      origin: [
        ...env.corsOrigins,
        /^http:\/\/localhost:\d+$/,
        /^http:\/\/127\.0\.0\.1:\d+$/,
      ],
    }),
  );
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  /**
   * Sign-in throttle. This app is publicly reachable and single-process by
   * design, so an in-memory counter is the right shape: no dependency, no
   * shared store. Keyed by the submitted username (not the IP — behind a
   * tunnel every request looks like 127.0.0.1) and counted whether or not the
   * account exists, so responses do not reveal which usernames are real.
   */
  const LOGIN_MAX_FAILURES = 5;
  const LOGIN_LOCK_MS = 15 * 60 * 1000;
  const loginFailures = new Map<string, { failures: number; lockedUntil: number }>();

  app.post("/api/auth/login", async (req, res) => {
    const body = parseBody(
      z.object({ username: z.string().min(1), password: z.string().min(1) }),
      req.body,
    );
    const key = body.username.trim().toLowerCase();
    const entry = loginFailures.get(key);
    const now = Date.now();
    if (entry && entry.lockedUntil > now) {
      const minutes = Math.ceil((entry.lockedUntil - now) / 60000);
      throw new TooManyRequestsError(
        `Too many failed sign-in attempts. Try again in ${minutes} minute(s).`,
      );
    }
    // A lock that has expired starts the count over; otherwise keep counting.
    const priorFailures = entry && entry.lockedUntil !== 0 ? 0 : (entry?.failures ?? 0);
    let user;
    try {
      user = await auth.login(body.username, body.password);
    } catch (err) {
      const failures = priorFailures + 1;
      loginFailures.set(key, {
        failures,
        lockedUntil: failures >= LOGIN_MAX_FAILURES ? now + LOGIN_LOCK_MS : 0,
      });
      throw err;
    }
    loginFailures.delete(key);
    const token = randomUUID();
    sessions.set(token, {
      userId: user.id,
      username: user.username,
      roleName: user.roleName,
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
    res.json({ token, user });
  });

  // --- everything below requires a valid session -------------------------
  const requireAuth = (req: Request, _res: Response, next: NextFunction): void => {
    const header = req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const session = token ? sessions.get(token) : undefined;
    if (!session || session.expiresAt < Date.now()) {
      if (token) sessions.delete(token);
      next(new UnauthorizedError("Missing or expired session."));
      return;
    }
    // The Banker role only records its own display-only payments.
    if (session.roleName === "Banker") {
      const allowed =
        req.path === "/api/banker-payments" ||
        req.path.startsWith("/api/banker-payments/") ||
        req.path === "/api/auth/change-password";
      if (!allowed) {
        next(new AppError("This role can only access Banker Payments.", "FORBIDDEN", 403));
        return;
      }
    }
    (req as Request & { user?: Session }).user = session;
    next();
  };

  /** `?activeOnly=false` includes deactivated rows; anything else means true. */
  const activeOnlyFlag = (req: Request): boolean => req.query.activeOnly !== "false";
  const searchFlag = (req: Request): string | undefined =>
    typeof req.query.search === "string" && req.query.search.trim()
      ? req.query.search.trim()
      : undefined;

  /** Aggregated landing-page figures (no cache: the queries are index-backed
   *  and always current, unlike the Python app's 5-minute in-process cache). */
  app.get("/api/dashboard", requireAuth, async (_req, res) => {
    res.json(await dashboard.get());
  });

  // --- chart of accounts -------------------------------------------------
  app.get("/api/accounts", requireAuth, async (req, res) => {
    res.json(await accounts.listWithDeleteFlags(activeOnlyFlag(req)));
  });

  app.post("/api/accounts", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        accountCode: z.string().optional(),
        accountName: z.string().min(1),
        accountType: z.enum(["ASSET", "LIABILITY", "EQUITY", "REVENUE", "EXPENSE"]),
        parentAccountId: z.number().int().positive().nullish(),
        openingBalance: z.number().optional(),
        accountSubtype: z.string().nullish(),
      }),
      req.body,
    );
    res.status(201).json(await accounts.create(body));
  });

  app.put("/api/accounts/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        accountName: z.string().min(1),
        openingBalance: z.number(),
        parentAccountId: z.number().int().positive().nullish(),
        isActive: z.boolean().optional(),
      }),
      req.body,
    );
    res.json(await accounts.update(Number(req.params.id), body));
  });

  app.post("/api/accounts/:id/deactivate", requireAuth, async (req, res) => {
    await accounts.deactivate(Number(req.params.id));
    res.json({ ok: true });
  });

  /** Hard delete — only accounts the service proved reference-free get here. */
  app.delete("/api/accounts/:id", requireAuth, async (req, res) => {
    await accounts.delete(Number(req.params.id));
    res.json({ ok: true });
  });

  // --- backups -----------------------------------------------------------
  app.get("/api/backup/status", requireAuth, async (_req, res) => {
    res.json(await backups.status());
  });

  app.post("/api/backup", requireAuth, async (_req, res) => {
    res.status(201).json(await backups.run());
  });

  // The live copy: a continuously refreshed, portable SQLite file.
  app.get("/api/backup/mirror", requireAuth, async (_req, res) => {
    if (!options.mirror) throw new ConfigurationError("The live local copy is not configured.");
    res.json(await options.mirror.status());
  });

  app.post("/api/backup/mirror", requireAuth, async (_req, res) => {
    if (!options.mirror) throw new ConfigurationError("The live local copy is not configured.");
    await options.mirror.runNow();
    res.json(await options.mirror.status());
  });

  app.get("/api/backup/mirror/download", requireAuth, async (_req, res) => {
    if (!options.mirror) throw new ConfigurationError("The live local copy is not configured.");
    const file = await options.mirror.read();
    res
      .type("application/octet-stream")
      .setHeader("Content-Disposition", 'attachment; filename="erp_mirror.db"')
      .send(file);
  });

  app.get("/api/backups/:file/download", requireAuth, (req, res) => {
    const target = backups.resolve(String(req.params.file));
    res.download(target);
  });

  app.post("/api/backups/:file/restore", requireAuth, (req, res) => {
    backups.restore(String(req.params.file));
    res.json({ ok: true });
  });

  // --- database hot-swap (local file engine only) ------------------------
  // The body is the raw .db file (Content-Type: application/octet-stream) and
  // the original name travels in X-Db-Filename. Only the local engine can do
  // this; a hosted database has no file to replace.
  app.get("/api/db/current", requireAuth, (_req, res) => {
    if (!options.swapper) throw new ConfigurationError("Database details are not available.");
    res.json(options.swapper.current());
  });

  app.post(
    "/api/db/swap",
    // Check the session before buffering up to 512 MB of request body.
    requireAuth,
    express.raw({ type: () => true, limit: "512mb" }),
    async (req, res) => {
      if (!options.swapper || !options.swapper.available) {
        throw new ConfigurationError(
          "Loading an uploaded database is only available when the server runs on a " +
            "local SQLite file (ERP_DB_ENGINE=local).",
        );
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new ValidationError("Send the .db file as the raw request body.");
      }
      const filename =
        (req.header("x-db-filename") ?? "uploaded.db").trim().slice(0, 200) || "uploaded.db";
      res.json(await options.swapper.swap(req.body, filename));
    },
  );

  app.post("/api/db/swap/reset", requireAuth, async (_req, res) => {
    if (!options.swapper || !options.swapper.available) {
      throw new ConfigurationError(
        "Loading an uploaded database is only available when the server runs on a local " +
          "SQLite file (ERP_DB_ENGINE=local).",
      );
    }
    res.json(await options.swapper.reset());
  });

  // --- cloud replica (local-primary mode) ---------------------------------
  app.get("/api/backup/replica", requireAuth, async (_req, res) => {
    if (!options.replica) throw new ConfigurationError("The cloud replica is not configured.");
    res.json(await options.replica.status());
  });

  app.post("/api/backup/replica/push", requireAuth, async (_req, res) => {
    if (!options.replica) throw new ConfigurationError("The cloud replica is not configured.");
    await options.replica.runNow();
    res.json(await options.replica.status());
  });

  // --- fixed assets ------------------------------------------------------
  app.get("/api/assets", requireAuth, async (_req, res) => {
    res.json(await assets.list());
  });

  app.get("/api/asset-codes", requireAuth, (_req, res) => {
    res.json(assets.codes());
  });

  app.post("/api/assets", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        assetName: z.string().min(1),
        assetCode: z.string().min(1),
        amount: z.number().positive(),
        purchaseDate: z.string().min(1),
        paymentType: z.enum(["CREDIT", "CASH", "BANK", "CHEQUE"]).optional(),
        classification: z.enum(["CURRENT", "NON_CURRENT"]).optional(),
        supplierId: z.number().int().positive().nullish(),
        dueDate: z.string().nullish(),
        notes: z.string().nullish(),
      }),
      req.body,
    );
    res.status(201).json(await assets.create(body));
  });

  const assetUpdateSchema = z.object({
    assetName: z.string().min(1),
    assetCode: z.string().min(1).optional(),
    amount: z.number().positive(),
    purchaseDate: z.string().min(1),
    paymentType: z.enum(["CREDIT", "CASH", "BANK", "CHEQUE"]).optional(),
    classification: z.enum(["CURRENT", "NON_CURRENT"]).optional(),
    supplierId: z.number().int().positive().nullish(),
    dueDate: z.string().nullish(),
    notes: z.string().nullish(),
  });

  app.put("/api/assets/:id", requireAuth, async (req, res) => {
    const body = parseBody(assetUpdateSchema, req.body);
    res.json(await assets.update(Number(req.params.id), body));
  });

  app.delete("/api/assets/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await assets.delete(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  app.post("/api/assets/:id/dispose", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        disposeDate: isoDateSchema,
        proceeds: z.coerce.number().min(0).optional(),
        notes: z.string().nullish(),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await assets.dispose(Number(req.params.id), { ...body, userId: user?.userId ?? null }),
    );
  });

  // --- parties (customers / suppliers) -----------------------------------
  app.get("/api/parties", requireAuth, async (req, res) => {
    const type = req.query.type;
    res.json(
      await parties.list({
        type: type === "CUSTOMER" || type === "SUPPLIER" ? type : undefined,
        activeOnly: activeOnlyFlag(req),
        search: searchFlag(req),
      }),
    );
  });

  app.get("/api/parties/balances", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.partyBalances(from, to));
  });

  app.post("/api/parties", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        name: z.string().min(1),
        partyType: z.enum(["CUSTOMER", "SUPPLIER", "BOTH"]),
        code: z.string().nullish(),
        creditLimit: z.number().nonnegative().optional(),
        accountId: z.number().int().positive().nullish(),
        phone: z.string().nullish(),
        address: z.string().nullish(),
        email: z.email().nullish(),
        customerCategory: z.enum(["FARMER", "INDIVIDUAL", "BUSINESS"]).nullish(),
      }),
      req.body,
    );
    res.status(201).json(await parties.create(body));
  });

  app.put("/api/parties/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        name: z.string().min(1),
        creditLimit: z.number().nonnegative(),
        accountId: z.number().int().positive().nullish(),
        isActive: z.boolean().optional(),
        partyType: z.enum(["CUSTOMER", "SUPPLIER", "BOTH"]).optional(),
        phone: z.string().nullish(),
        address: z.string().nullish(),
        email: z.email().nullish(),
        customerCategory: z.enum(["FARMER", "INDIVIDUAL", "BUSINESS"]).nullish(),
      }),
      req.body,
    );
    res.json(await parties.update(Number(req.params.id), body));
  });

  app.post("/api/parties/:id/deactivate", requireAuth, async (req, res) => {
    await parties.deactivate(Number(req.params.id));
    res.json({ ok: true });
  });

  /** Bulk party opening balances -> one balanced OPENING entry dated `date`. */
  app.post("/api/parties/opening-balances", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        date: isoDateSchema.optional(),
        entries: z
          .array(
            z.object({
              partyId: z.number().int().positive(),
              debit: z.number().optional(),
              credit: z.number().optional(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    res.status(201).json(await parties.postOpeningBalances(body.entries, body.date));
  });

  /** Saved opening-balance changes, newest first. */
  app.get("/api/parties/opening-balances/changes", requireAuth, async (_req, res) => {
    res.json(await parties.listOpeningBalanceChanges());
  });

  /** Delete one change and restore the prior balances of the parties it set. */
  app.delete("/api/parties/opening-balances/changes/:id", requireAuth, async (req, res) => {
    res.json(await parties.deleteOpeningBalanceChange(Number(req.params.id)));
  });

  // --- items -------------------------------------------------------------
  app.get("/api/items", requireAuth, async (req, res) => {
    const type = req.query.type;
    res.json(
      await items.list({
        activeOnly: activeOnlyFlag(req),
        search: searchFlag(req),
        unpricedOnly: req.query.unpriced === "true",
        itemType:
          type === "RAW_MATERIAL" || type === "PACKING_MATERIAL" || type === "FINISHED_GOOD"
            ? type
            : undefined,
      }),
    );
  });

  /** Production/packing runs that consumed each item, oldest first. */
  app.get("/api/items/consumption", requireAuth, async (_req, res) => {
    res.json(await items.consumptionHistory());
  });

  app.get("/api/tax-rates", requireAuth, async (_req, res) => {
    res.json(await items.taxRates());
  });

  app.post("/api/items", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        itemName: z.string().min(1),
        unit: z.string().optional(),
        itemCode: z.string().nullish(),
        notes: z.string().nullish(),
        purchasePrice: z.number().nonnegative().optional(),
        sellingPrice: z.number().nonnegative().optional(),
        minimumStock: z.number().nonnegative().optional(),
        maximumStock: z.number().nonnegative().optional(),
        taxRateId: z.number().int().positive().nullish(),
        itemType: z.enum(["RAW_MATERIAL", "PACKING_MATERIAL", "FINISHED_GOOD"]).optional(),
        categoryId: z.number().int().positive().nullish(),
      }),
      req.body,
    );
    res.status(201).json(await items.create(body));
  });

  /** Bulk-set the purchase price of many items (the missing-prices tool). */
  app.put("/api/items/prices", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        items: z
          .array(
            z.object({
              id: z.number().int().positive(),
              purchasePrice: z.number().nonnegative(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    res.json(await items.setPrices(body.items));
  });

  app.put("/api/items/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        itemName: z.string().min(1),
        notes: z.string().nullish(),
        unit: z.string().min(1),
        purchasePrice: z.number().nonnegative(),
        sellingPrice: z.number().nonnegative(),
        minimumStock: z.number().nonnegative(),
        maximumStock: z.number().nonnegative(),
        taxRateId: z.number().int().positive().nullish(),
        itemType: z.enum(["RAW_MATERIAL", "PACKING_MATERIAL", "FINISHED_GOOD"]),
        categoryId: z.number().int().positive().nullish(),
        isActive: z.boolean().optional(),
      }),
      req.body,
    );
    res.json(await items.update(Number(req.params.id), body));
  });

  app.post("/api/items/:id/deactivate", requireAuth, async (req, res) => {
    await items.deactivate(Number(req.params.id));
    res.json({ ok: true });
  });

  // --- item tags ---------------------------------------------------------
  /** All tags plus their item assignments (one call fills the tag dialog). */
  app.get("/api/item-tags", requireAuth, async (_req, res) => {
    res.json(await items.listTags());
  });

  app.post("/api/item-tags", requireAuth, async (req, res) => {
    const body = parseBody(z.object({ name: z.string().min(1) }), req.body);
    res.status(201).json(await items.createTag(body.name));
  });

  /** Add and/or remove one tag on the given items. */
  app.post("/api/item-tags/:id/items", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        add: z.array(z.number().int().positive()).optional(),
        remove: z.array(z.number().int().positive()).optional(),
      }),
      req.body,
    );
    res.json(await items.setTagItems(Number(req.params.id), body));
  });

  /** Opening stock: creates the batch + OPENING movement, and an OPENING entry
   *  against A/P when a supplier is supplied. */
  app.post("/api/items/:id/opening-stock", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        quantity: z.number().positive(),
        unitCost: z.number().nonnegative().optional(),
        batchNumber: z.string().nullish(),
        expiryDate: z.string().nullish(),
        partyId: z.number().int().positive().nullish(),
        warehouseId: z.number().int().positive().optional(),
      }),
      req.body,
    );
    res.status(201).json(await items.addOpeningStock({ itemId: Number(req.params.id), ...body }));
  });

  /** Set one item's current stock (adds stock or removes it FIFO, with a
   *  dated stock-adjustment entry against Retained Earnings). */
  app.post("/api/items/:id/stock", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        quantityOnHand: z.number().nonnegative(),
        entryDate: isoDateSchema.nullish(),
        reason: z.string().nullish(),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await items.setCurrentStock({
        itemId: Number(req.params.id),
        ...body,
        createdBy: user?.userId ?? null,
      }),
    );
  });

  /** Bulk "fix negative stock": real qty on hand + unit cost per item, one entry. */
  app.post("/api/items/stock-values", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        entryDate: isoDateSchema.optional(),
        entries: z
          .array(
            z.object({
              itemId: z.number().int().positive(),
              quantityOnHand: z.number().nonnegative(),
              unitCost: z.number().nonnegative(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res
      .status(201)
      .json(await items.setStockValues(body.entries, body.entryDate, user?.userId ?? null));
  });

  /** Saved stock-value corrections, newest first, with their item lines. */
  app.get("/api/items/stock-values", requireAuth, async (_req, res) => {
    res.json(await items.listStockValues());
  });

  /** Undo a correction; refused once its stock has been consumed or sold. */
  app.delete("/api/items/stock-values/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    res.json(await items.reverseStockValues(Number(req.params.id), user?.userId ?? null));
  });

  // --- stock ledger reset ------------------------------------------------
  /** Reset history, newest first (each row can be restored from the UI). */
  app.get("/api/stock-ledger/resets", requireAuth, async (_req, res) => {
    res.json(await stockLedger.list());
  });

  /**
   * Zero every batch quantity. The database snapshot is taken FIRST: if it
   * fails the request fails and nothing is zeroed, so a reset always has a
   * recoverable copy behind it. Stock-only — no journal entry is posted.
   */
  app.post("/api/stock-ledger/zero", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    const body = parseBody(
      z.object({ reason: z.string().max(500).nullish() }),
      req.body ?? {},
    );
    const snapshot = await backups.run();
    const result = await stockLedger.zero({
      reason: body.reason ?? null,
      createdBy: user?.userId ?? null,
      snapshotFile: snapshot.file,
    });
    res.status(201).json({ ...result, snapshotPath: snapshot.path });
  });

  /** Undo a reset: put each batch's recorded quantity back. */
  app.post("/api/stock-ledger/resets/:id/restore", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    res.json(await stockLedger.restore(Number(req.params.id), user?.userId ?? null));
  });

  app.get("/api/sales-invoices", requireAuth, async (req, res) => {
    const query = parseBody(
      z.object({
        limit: z.coerce.number().int().min(1).max(500).optional(),
        offset: z.coerce.number().int().min(0).optional(),
        search: z.string().optional(),
      }),
      req.query,
    );
    res.json(await sales.list({ ...query, all: req.query.all === "1" }));
  });

  app.get("/api/sales-invoices/:id", requireAuth, async (req, res) => {
    res.json(await sales.getById(Number(req.params.id)));
  });

  app.get("/api/sales-invoices/:id/payments", requireAuth, async (req, res) => {
    res.json(await sales.listPaymentsForInvoice(Number(req.params.id)));
  });

  app.post("/api/sales-invoices", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        customerId: z.coerce.number().int().positive(),
        invoiceDate: isoDateSchema,
        paymentType: z.enum(["CASH", "BANK", "CHEQUE", "CREDIT"]),
        invoiceNumber: z.string().min(1).nullish(),
        notes: z.string().nullish(),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        warehouseId: z.coerce.number().int().positive().optional(),
        ignoreStock: z.boolean().optional(),
        items: z
          .array(
            z.object({
              itemId: z.coerce.number().int().positive(),
              quantity: z.coerce.number().positive(),
              unitPrice: z.coerce.number().min(0),
              discountAmount: z.coerce.number().min(0).optional(),
              taxAmount: z.coerce.number().min(0).optional(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    const invoice = await sales.createSalesInvoice({ ...body, createdBy: user?.userId ?? null });
    res.status(201).json(invoice);
  });

  app.put("/api/sales-invoices/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        customerId: z.coerce.number().int().positive(),
        invoiceDate: isoDateSchema,
        paymentType: z.enum(["CASH", "BANK", "CHEQUE", "CREDIT"]),
        notes: z.string().nullish(),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        warehouseId: z.coerce.number().int().positive().optional(),
        ignoreStock: z.boolean().optional(),
        items: z
          .array(
            z.object({
              itemId: z.coerce.number().int().positive(),
              quantity: z.coerce.number().positive(),
              unitPrice: z.coerce.number().min(0),
              discountAmount: z.coerce.number().min(0).optional(),
              taxAmount: z.coerce.number().min(0).optional(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await sales.updateSalesInvoice(Number(req.params.id), {
        ...body,
        createdBy: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/sales-invoices/:id", requireAuth, async (req, res) => {
    await sales.deleteSalesInvoice(Number(req.params.id));
    res.json({ ok: true });
  });

  app.get("/api/purchase-invoices", requireAuth, async (req, res) => {
    const query = parseBody(
      z.object({
        limit: z.coerce.number().int().min(1).max(500).optional(),
        offset: z.coerce.number().int().min(0).optional(),
        search: z.string().optional(),
      }),
      req.query,
    );
    res.json(await purchases.list({ ...query, all: req.query.all === "1" }));
  });

  app.get("/api/purchase-invoices/:id", requireAuth, async (req, res) => {
    res.json(await purchases.getById(Number(req.params.id)));
  });

  app.get("/api/purchase-invoices/:id/payments", requireAuth, async (req, res) => {
    res.json(await purchases.listPaymentsForInvoice(Number(req.params.id)));
  });

  app.post("/api/purchase-invoices", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        supplierId: z.coerce.number().int().positive(),
        invoiceDate: isoDateSchema,
        paymentType: z.enum(["CASH", "BANK", "CHEQUE", "CREDIT"]),
        invoiceNumber: z.string().min(1).nullish(),
        notes: z.string().nullish(),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        warehouseId: z.coerce.number().int().positive().optional(),
        items: z
          .array(
            z.object({
              itemId: z.coerce.number().int().positive(),
              quantity: z.coerce.number().positive(),
              unitCost: z.coerce.number().min(0),
              discountAmount: z.coerce.number().min(0).optional(),
              taxAmount: z.coerce.number().min(0).optional(),
              batchNumber: z.string().nullish(),
              manufacturingDate: z.string().nullish(),
              expiryDate: z.string().nullish(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    const invoice = await purchases.createPurchaseInvoice({ ...body, createdBy: user?.userId ?? null });
    res.status(201).json(invoice);
  });

  app.put("/api/purchase-invoices/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        supplierId: z.coerce.number().int().positive(),
        invoiceDate: isoDateSchema,
        paymentType: z.enum(["CASH", "BANK", "CHEQUE", "CREDIT"]),
        notes: z.string().nullish(),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        warehouseId: z.coerce.number().int().positive().optional(),
        items: z
          .array(
            z.object({
              itemId: z.coerce.number().int().positive(),
              quantity: z.coerce.number().positive(),
              unitCost: z.coerce.number().min(0),
              discountAmount: z.coerce.number().min(0).optional(),
              taxAmount: z.coerce.number().min(0).optional(),
              batchNumber: z.string().nullish(),
              manufacturingDate: z.string().nullish(),
              expiryDate: z.string().nullish(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await purchases.updatePurchaseInvoice(Number(req.params.id), {
        ...body,
        createdBy: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/purchase-invoices/:id", requireAuth, async (req, res) => {
    await purchases.deletePurchaseInvoice(Number(req.params.id));
    res.json({ ok: true });
  });

  // --- banker (display-only payments; never touches the ledger) -----------
  app.get("/api/banker-payments", requireAuth, async (_req, res) => {
    res.json(await bankerPayments.list());
  });

  app.post("/api/banker-payments", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        direction: z.enum(["RECEIVED", "DONE"]),
        date: isoDateSchema,
        counterparty: z.string().min(1),
        amount: z.coerce.number().positive(),
        notes: z.string().nullish(),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res
      .status(201)
      .json(await bankerPayments.create({ ...body, createdBy: user?.userId ?? null }));
  });

  app.delete("/api/banker-payments/:id", requireAuth, async (req, res) => {
    await bankerPayments.delete(Number(req.params.id));
    res.json({ ok: true });
  });

  app.get("/api/payments", requireAuth, async (_req, res) => {
    res.json(await payments.listPayments());
  });

  app.get("/api/receipts", requireAuth, async (_req, res) => {
    res.json(await payments.listReceipts());
  });

  app.post("/api/payments", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        supplierId: z.coerce.number().int().positive(),
        amount: z.coerce.number().positive(),
        paymentDate: isoDateSchema,
        paymentMethod: z.enum(["CASH", "BANK", "CHEQUE"]),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        referenceNo: z.string().nullish(),
        notes: z.string().nullish(),
        purchaseInvoiceId: z.coerce.number().int().positive().nullish(),
      }),
      req.body,
    );
    res.status(201).json(await payments.paySupplier(body));
  });

  app.post("/api/receipts", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        customerId: z.coerce.number().int().positive(),
        amount: z.coerce.number().positive(),
        paymentDate: isoDateSchema,
        paymentMethod: z.enum(["CASH", "BANK", "CHEQUE"]),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        referenceNo: z.string().nullish(),
        notes: z.string().nullish(),
        salesInvoiceId: z.coerce.number().int().positive().nullish(),
      }),
      req.body,
    );
    res.status(201).json(await payments.receivePayment(body));
  });

  const paymentSchema = z.object({
    supplierId: z.coerce.number().int().positive(),
    amount: z.coerce.number().positive(),
    paymentDate: isoDateSchema,
    paymentMethod: z.enum(["CASH", "BANK", "CHEQUE"]),
    bankAccountId: z.coerce.number().int().positive().nullish(),
    referenceNo: z.string().nullish(),
    notes: z.string().nullish(),
  });

  const receiptSchema = z.object({
    customerId: z.coerce.number().int().positive(),
    amount: z.coerce.number().positive(),
    paymentDate: isoDateSchema,
    paymentMethod: z.enum(["CASH", "BANK", "CHEQUE"]),
    bankAccountId: z.coerce.number().int().positive().nullish(),
    referenceNo: z.string().nullish(),
    notes: z.string().nullish(),
  });

  app.put("/api/payments/:id", requireAuth, async (req, res) => {
    const body = parseBody(paymentSchema, req.body);
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await payments.updatePayment(Number(req.params.id), {
        ...body,
        userId: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/payments/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await payments.deletePayment(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  app.put("/api/receipts/:id", requireAuth, async (req, res) => {
    const body = parseBody(receiptSchema, req.body);
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await payments.updateReceipt(Number(req.params.id), {
        ...body,
        userId: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/receipts/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await payments.deleteReceipt(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  app.get("/api/boms", requireAuth, async (req, res) => {
    res.json(await manufacturing.listBoms(activeOnlyFlag(req)));
  });

  app.get("/api/boms/:id", requireAuth, async (req, res) => {
    res.json(await manufacturing.getBom(Number(req.params.id)));
  });

  app.post("/api/boms", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        finishedItemId: z.coerce.number().int().positive().nullish(),
        outputQuantity: z.coerce.number().positive(),
        bomName: z.string().nullish(),
        notes: z.string().nullish(),
        components: z
          .array(
            z.object({
              componentItemId: z.coerce.number().int().positive(),
              quantityRequired: z.coerce.number().positive(),
              wastagePercent: z.coerce.number().min(0).max(100).optional(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    res.status(201).json(await manufacturing.createBom(body));
  });

  app.put("/api/boms/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        finishedItemId: z.coerce.number().int().positive().nullish(),
        outputQuantity: z.coerce.number().positive(),
        bomName: z.string().nullish(),
        notes: z.string().nullish(),
        isActive: z.boolean().optional(),
        components: z
          .array(
            z.object({
              componentItemId: z.coerce.number().int().positive(),
              quantityRequired: z.coerce.number().positive(),
              wastagePercent: z.coerce.number().min(0).max(100).optional(),
            }),
          )
          .min(1),
      }),
      req.body,
    );
    res.json(await manufacturing.updateBom(Number(req.params.id), body));
  });

  app.delete("/api/boms/:id", requireAuth, async (req, res) => {
    await manufacturing.deleteBom(Number(req.params.id));
    res.json({ ok: true });
  });

  app.get("/api/production-orders", requireAuth, async (_req, res) => {
    res.json(await manufacturing.listProductionOrders());
  });

  app.get("/api/production-orders/:id", requireAuth, async (req, res) => {
    res.json(await manufacturing.getProductionOrder(Number(req.params.id)));
  });

  app.post("/api/production-orders", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        bomId: z.coerce.number().int().positive().nullish(),
        plannedQuantity: z.coerce.number().positive(),
        manufacturingDate: isoDateSchema,
        orderNumber: z.string().nullish(),
        expiryDate: optionalIsoDateSchema,
        notes: z.string().nullish(),
        warehouseId: z.coerce.number().int().positive().optional(),
        // Manual run: saves a per-unit BOM from the run's component totals.
        bomName: z.string().nullish(),
        // With a BOM: the run's own recipe (0 = skip this run), kept on the order.
        components: z
          .array(
            z.object({
              componentItemId: z.coerce.number().int().positive(),
              quantityRequired: z.coerce.number().min(0),
              wastagePercent: z.coerce.number().min(0).max(100).optional(),
            }),
          )
          .nullish(),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res.status(201).json(
      await manufacturing.createProductionOrder({ ...body, createdBy: user?.userId ?? null }),
    );
  });

  app.post("/api/production-orders/:id/start", requireAuth, async (req, res) => {
    await manufacturing.startProduction(Number(req.params.id));
    res.json({ status: "IN_PROGRESS" });
  });

  app.put("/api/production-orders/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        bomId: z.coerce.number().int().positive().nullish(),
        plannedQuantity: z.coerce.number().positive(),
        manufacturingDate: isoDateSchema,
        expiryDate: optionalIsoDateSchema,
        notes: z.string().nullish(),
        // Manual run on an edit: saves a brand-new per-unit BOM.
        bomName: z.string().nullish(),
        // With a BOM: the run's own recipe (0 = skip this run), kept on the order.
        components: z
          .array(
            z.object({
              componentItemId: z.coerce.number().int().positive(),
              quantityRequired: z.coerce.number().min(0),
              wastagePercent: z.coerce.number().min(0).max(100).optional(),
            }),
          )
          .nullish(),
      }),
      req.body,
    );
    await manufacturing.updateProductionOrder(Number(req.params.id), body);
    res.json({ ok: true });
  });

  app.delete("/api/production-orders/:id", requireAuth, async (req, res) => {
    await manufacturing.deleteProductionOrder(Number(req.params.id));
    res.json({ ok: true });
  });

  app.post("/api/production-orders/:id/produce", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        actualQuantity: z.coerce.number().positive(),
        wastageQuantity: z.coerce.number().min(0).optional(),
        outputBatchNumber: z.string().nullish(),
      }),
      req.body,
    );
    res.json(await manufacturing.produceProduction(Number(req.params.id), body));
  });

  // Header-only edit: allowed on any status, never touches stock or the journal.
  app.patch("/api/production-orders/:id/header", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        orderNumber: z.string().nullish(),
        manufacturingDate: isoDateSchema,
        expiryDate: optionalIsoDateSchema,
        notes: z.string().nullish(),
      }),
      req.body,
    );
    await manufacturing.updateProductionOrderHeader(Number(req.params.id), body);
    res.json({ ok: true });
  });

  app.post("/api/production-orders/:id/reopen", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({ force: z.boolean().optional() }),
      req.body ?? {},
    );
    await manufacturing.reopenProductionOrder(Number(req.params.id), body);
    res.json({ status: "DRAFT" });
  });

  app.get("/api/packing-orders", requireAuth, async (_req, res) => {
    res.json(await manufacturing.listPackingOrders());
  });

  app.get("/api/packing-orders/:id", requireAuth, async (req, res) => {
    res.json(await manufacturing.getPackingOrder(Number(req.params.id)));
  });

  app.post("/api/packing-orders", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        bomId: z.coerce.number().int().positive().nullish(),
        plannedQuantity: z.coerce.number().positive(),
        manufacturingDate: isoDateSchema,
        orderNumber: z.string().nullish(),
        expiryDate: optionalIsoDateSchema,
        notes: z.string().nullish(),
        warehouseId: z.coerce.number().int().positive().optional(),
        // Manual run: saves a per-unit packing BOM from the run's totals.
        packingBomName: z.string().nullish(),
        outputItemId: z.coerce.number().int().positive().nullish(),
        unpackedItemId: z.coerce.number().int().positive().nullish(),
        unpackedQuantity: z.coerce.number().positive().nullish(),
        materials: z
          .array(
            z.object({
              componentItemId: z.coerce.number().int().positive(),
              quantityRequired: z.coerce.number().positive(),
              wastagePercent: z.coerce.number().min(0).max(100).optional(),
            }),
          )
          .nullish(),
        // With a BOM: the run's own recipe (0 = skip this run), kept on the order.
        components: z
          .array(
            z.object({
              componentItemId: z.coerce.number().int().positive(),
              quantityRequired: z.coerce.number().min(0),
              wastagePercent: z.coerce.number().min(0).max(100).optional(),
            }),
          )
          .nullish(),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res.status(201).json(
      await manufacturing.createPackingOrder({ ...body, createdBy: user?.userId ?? null }),
    );
  });

  app.put("/api/packing-orders/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        bomId: z.coerce.number().int().positive().nullish(),
        plannedQuantity: z.coerce.number().positive(),
        manufacturingDate: isoDateSchema,
        expiryDate: optionalIsoDateSchema,
        notes: z.string().nullish(),
        // Manual run on an edit: saves a brand-new per-unit BOM.
        packingBomName: z.string().nullish(),
        outputItemId: z.coerce.number().int().positive().nullish(),
        unpackedItemId: z.coerce.number().int().positive().nullish(),
        unpackedQuantity: z.coerce.number().positive().nullish(),
        materials: z
          .array(
            z.object({
              componentItemId: z.coerce.number().int().positive(),
              quantityRequired: z.coerce.number().positive(),
              wastagePercent: z.coerce.number().min(0).max(100).optional(),
            }),
          )
          .nullish(),
        // With a BOM: the run's own recipe (0 = skip this run), kept on the order.
        components: z
          .array(
            z.object({
              componentItemId: z.coerce.number().int().positive(),
              quantityRequired: z.coerce.number().min(0),
              wastagePercent: z.coerce.number().min(0).max(100).optional(),
            }),
          )
          .nullish(),
      }),
      req.body,
    );
    await manufacturing.updatePackingOrder(Number(req.params.id), body);
    res.json({ ok: true });
  });

  // Header-only edit: allowed on any status, never touches stock or the journal.
  app.patch("/api/packing-orders/:id/header", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        orderNumber: z.string().nullish(),
        manufacturingDate: isoDateSchema,
        expiryDate: optionalIsoDateSchema,
        notes: z.string().nullish(),
      }),
      req.body,
    );
    await manufacturing.updatePackingOrderHeader(Number(req.params.id), body);
    res.json({ ok: true });
  });

  app.delete("/api/packing-orders/:id", requireAuth, async (req, res) => {
    await manufacturing.deletePackingOrder(Number(req.params.id));
    res.json({ ok: true });
  });

  app.post("/api/packing-orders/:id/start", requireAuth, async (req, res) => {
    await manufacturing.startPacking(Number(req.params.id));
    res.json({ status: "IN_PROGRESS" });
  });

  app.post("/api/packing-orders/:id/pack", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        units: z.coerce.number().positive().nullish(),
        unpackedQuantity: z.coerce.number().positive().nullish(),
        outputBatchNumber: z.string().nullish(),
        materials: z
          .array(
            z.object({
              itemId: z.coerce.number().int().positive(),
              quantity: z.coerce.number().positive(),
            }),
          )
          .nullish(),
      }),
      req.body ?? {},
    );
    res.json(await manufacturing.packPackingOrder(Number(req.params.id), body));
  });

  app.post("/api/packing-orders/:id/reopen", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({ force: z.boolean().optional() }),
      req.body ?? {},
    );
    await manufacturing.reopenPackingOrder(Number(req.params.id), body);
    res.json({ status: "DRAFT" });
  });

  app.get("/api/expenses", requireAuth, async (_req, res) => {
    res.json(await expenses.listExpenses());
  });

  app.post("/api/expenses", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        accountId: z.coerce.number().int().positive().nullish(),
        expenseDate: isoDateSchema,
        amount: z.coerce.number().positive(),
        paymentMethod: z.enum(["CASH", "BANK", "CHEQUE"]),
        payLater: z.boolean().optional(),
        partyId: z.coerce.number().int().positive().nullish(),
        dueDate: isoDateSchema.nullish(),
        voucherNumber: z.string().nullish(),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        description: z.string().nullish(),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res.status(201).json(await expenses.createExpense({ ...body, createdBy: user?.userId ?? null }));
  });

  /** Settle an unpaid expense bill (Dr Accounts Payable / Cr cash|bank). */
  app.post("/api/expenses/:id/pay", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    const body = parseBody(
      z.object({
        paymentMethod: z.enum(["CASH", "BANK", "CHEQUE"]),
        paymentDate: isoDateSchema.optional(),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        chequeId: z.coerce.number().int().positive().nullish(),
      }),
      req.body,
    );
    res.json(
      await expenses.payExpense(Number(req.params.id), {
        ...body,
        createdBy: user?.userId ?? null,
      }),
    );
  });

  app.put("/api/expenses/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        accountId: z.coerce.number().int().positive().nullish(),
        expenseDate: isoDateSchema,
        amount: z.coerce.number().positive(),
        paymentMethod: z.enum(["CASH", "BANK", "CHEQUE"]),
        partyId: z.coerce.number().int().positive().nullish(),
        dueDate: isoDateSchema.nullish(),
        bankAccountId: z.coerce.number().int().positive().nullish(),
        chequeId: z.coerce.number().int().positive().nullish(),
        description: z.string().nullish(),
      }),
      req.body,
    );
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await expenses.updateExpense(Number(req.params.id), {
        ...body,
        userId: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/expenses/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await expenses.deleteExpense(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  /** Reverse the settlement of a pay-later bill (returns it to UNPAID). */
  app.delete("/api/expenses/:id/settlement", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await expenses.deleteExpenseSettlement(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  app.get("/api/bank-accounts", requireAuth, async (_req, res) => {
    res.json(await banking.listBankAccounts());
  });

  app.post("/api/bank-accounts", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        bankName: z.string().min(1),
        accountTitle: z.string().min(1),
        accountNumber: z.string().min(1),
        openingBalance: z.coerce.number().min(0).optional(),
        branchCode: z.string().nullish(),
        iban: z.string().nullish(),
      }),
      req.body,
    );
    res.status(201).json(await banking.createBankAccount(body));
  });

  app.get("/api/bank-accounts/:id/balance", requireAuth, async (req, res) => {
    res.json({ balance: await banking.getBalance(Number(req.params.id)) });
  });

  app.get("/api/bank-transactions", requireAuth, async (_req, res) => {
    res.json(await banking.listTransactions());
  });

  const movementSchema = z.object({
    bankAccountId: z.coerce.number().int().positive(),
    amount: z.coerce.number().positive(),
    date: isoDateSchema,
    referenceNo: z.string().nullish(),
    notes: z.string().nullish(),
  });

  app.post("/api/bank-transactions/deposit", requireAuth, async (req, res) => {
    res.status(201).json(await banking.deposit(parseBody(movementSchema, req.body)));
  });

  app.post("/api/bank-transactions/withdraw", requireAuth, async (req, res) => {
    res.status(201).json(await banking.withdraw(parseBody(movementSchema, req.body)));
  });

  app.put("/api/bank-transactions/:id", requireAuth, async (req, res) => {
    const body = parseBody(movementSchema.extend({ type: z.enum(["DEPOSIT", "WITHDRAWAL"]) }), req.body);
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await banking.updateTransaction(Number(req.params.id), {
        ...body,
        userId: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/bank-transactions/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await banking.deleteTransaction(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  app.get("/api/cheques", requireAuth, async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    res.json(await banking.listCheques(status));
  });

  const chequeSchema = z.object({
    bankAccountId: z.coerce.number().int().positive(),
    chequeNumber: z.string().min(1),
    amount: z.coerce.number().positive(),
    chequeDate: isoDateSchema,
    partyId: z.coerce.number().int().positive().nullish(),
    notes: z.string().nullish(),
  });

  app.post("/api/cheques/issue", requireAuth, async (req, res) => {
    res.status(201).json(await banking.issueCheque(parseBody(chequeSchema, req.body)));
  });

  app.post("/api/cheques/receive", requireAuth, async (req, res) => {
    res.status(201).json(await banking.receiveCheque(parseBody(chequeSchema, req.body)));
  });

  app.post("/api/cheques/:id/clear", requireAuth, async (req, res) => {
    res.json(await banking.clearCheque(Number(req.params.id)));
  });

  app.post("/api/cheques/:id/bounce", requireAuth, async (req, res) => {
    await banking.bounceCheque(Number(req.params.id));
    res.json({ status: "BOUNCED" });
  });

  app.post("/api/cheques/:id/lose", requireAuth, async (req, res) => {
    await banking.loseCheque(Number(req.params.id));
    res.json({ status: "LOST" });
  });

  app.put("/api/cheques/:id", requireAuth, async (req, res) => {
    const body = parseBody(chequeSchema, req.body);
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await banking.updateCheque(Number(req.params.id), {
        ...body,
        userId: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/cheques/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await banking.deleteCheque(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  app.post("/api/cheques/:id/cancel", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await banking.cancelCheque(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  app.get("/api/sales-returns", requireAuth, async (_req, res) => {
    res.json(await returns.listSalesReturns());
  });

  app.get("/api/sales-returns/:id", requireAuth, async (req, res) => {
    res.json(await returns.getSalesReturn(Number(req.params.id)));
  });

  app.post("/api/sales-returns", requireAuth, async (req, res) => {
    const body = parseBody(returnSchema, req.body);
    const user = (req as Request & { user?: Session }).user;
    res.status(201).json(await returns.createSalesReturn({ ...body, createdBy: user?.userId ?? null }));
  });

  app.put("/api/sales-returns/:id", requireAuth, async (req, res) => {
    const body = parseBody(returnSchema, req.body);
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await returns.updateSalesReturn(Number(req.params.id), {
        ...body,
        createdBy: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/sales-returns/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await returns.deleteSalesReturn(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  app.get("/api/purchase-returns", requireAuth, async (_req, res) => {
    res.json(await returns.listPurchaseReturns());
  });

  app.get("/api/purchase-returns/:id", requireAuth, async (req, res) => {
    res.json(await returns.getPurchaseReturn(Number(req.params.id)));
  });

  app.post("/api/purchase-returns", requireAuth, async (req, res) => {
    const body = parseBody(returnSchema, req.body);
    const user = (req as Request & { user?: Session }).user;
    res
      .status(201)
      .json(await returns.createPurchaseReturn({ ...body, createdBy: user?.userId ?? null }));
  });

  app.put("/api/purchase-returns/:id", requireAuth, async (req, res) => {
    const body = parseBody(returnSchema, req.body);
    const user = (req as Request & { user?: Session }).user;
    res.json(
      await returns.updatePurchaseReturn(Number(req.params.id), {
        ...body,
        createdBy: user?.userId ?? null,
      }),
    );
  });

  app.delete("/api/purchase-returns/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await returns.deletePurchaseReturn(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  /** One manual journal voucher as a standalone Excel workbook. */
  app.get("/api/journal-entries/:id/export.xlsx", requireAuth, async (req, res) => {
    const file = await reportXlsx.journalVoucher(Number(req.params.id));
    res.attachment(file.fileName);
    res.type(SHEET_MIME);
    res.send(file.buffer);
  });

  /** One manual journal voucher as a printable PDF. */
  app.get("/api/journal-entries/:id/export.pdf", requireAuth, async (req, res) => {
    const file = await reportPdf.journalVoucher(Number(req.params.id));
    res.attachment(file.fileName);
    res.type(PDF_MIME);
    res.send(file.buffer);
  });

  /** Read any document's backing entry, e.g. sourceTable "expenses". */
  app.get("/api/journal-entries/:sourceTable/:sourceId", requireAuth, async (req, res) => {
    const entry = await accounting.getJournalEntry(
      String(req.params.sourceTable),
      Number(req.params.sourceId),
    );
    res.json(entry);
  });

  const asAtQuery = (req: Request): string | null =>
    typeof req.query.asAt === "string" && req.query.asAt ? req.query.asAt : null;

  const journalLineSchema = z.object({
    accountId: z.coerce.number().int().positive(),
    partyId: z.coerce.number().int().positive().nullish(),
    description: z.string().nullish(),
    debit: z.coerce.number().min(0).optional(),
    credit: z.coerce.number().min(0).optional(),
  });

  const manualJournalSchema = z.object({
    entryDate: isoDateSchema,
    narration: z.string().nullish(),
    referenceNo: z.string().nullish(),
    voucherNumber: z.string().nullish(),
    lines: z.array(journalLineSchema).min(2),
  });

  /** Manual journal vouchers (JV-), newest first. */
  app.get("/api/journal-entries", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await accounting.listManualJournals({ from, to }));
  });

  app.post("/api/journal-entries", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    const body = parseBody(manualJournalSchema, req.body);
    res
      .status(201)
      .json(
        await accounting.createManualJournal({ ...body, createdBy: user?.userId ?? null }),
      );
  });

  /**
   * Edit a manual voucher in place. The voucher number is kept; the body only
   * carries the date, narration, reference and replacement lines.
   */
  app.put("/api/journal-entries/:id", requireAuth, async (req, res) => {
    const body = parseBody(manualJournalSchema, req.body);
    res.json(await accounting.updateManualJournal(Number(req.params.id), body));
  });

  /** Remove a manual voucher from the ledger; Deleted records can restore it. */
  app.delete("/api/journal-entries/:id", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    await accounting.deleteManualJournal(Number(req.params.id), user?.userId ?? null);
    res.json({ ok: true });
  });

  /** Correct a manual voucher by posting its opposite on a chosen date. */
  app.post("/api/journal-entries/:id/reverse", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    const body = parseBody(
      z.object({
        reversalDate: isoDateSchema.optional(),
        narration: z.string().nullish(),
      }),
      req.body ?? {},
    );
    res.status(201).json(
      await accounting.reverseManualJournal(Number(req.params.id), {
        ...body,
        createdBy: user?.userId ?? null,
      }),
    );
  });

  app.get("/api/reports/trial-balance", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.trialBalance({ from, to }));
  });

  app.get("/api/reports/profit-and-loss", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.profitAndLoss({ from, to }));
  });

  app.get("/api/reports/balance-sheet", requireAuth, async (req, res) => {
    res.json(await reports.balanceSheet(asAtQuery(req)));
  });

  /** Materials consumed on the periodic basis: opening + purchases − closing stock. */
  app.get("/api/reports/materials-consumption", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.materialsConsumption(from, to));
  });

  /** Consumed material grouped by item tag: RM and PM per tag, plus untagged. */
  app.get("/api/reports/consumption-by-tag", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.tagConsumption(from, to));
  });

  /** All five page reports from one trial-balance read (the page's load path). */
  app.get("/api/reports/all", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await buildReportsBundle(db, companyId, { from, to, asAt: asAtQuery(req) }));
  });

  const dateRangeQuery = (req: Request): { from?: string; to?: string } => {
    const from = typeof req.query.from === "string" && req.query.from ? req.query.from : undefined;
    const to = typeof req.query.to === "string" && req.query.to ? req.query.to : undefined;
    if (from) validateIsoDate(from);
    if (to) validateIsoDate(to);
    return { from, to };
  };

  app.get("/api/reports/party-ledger", requireAuth, async (req, res) => {
    const query = parseBody(
      z.object({
        partyId: z.coerce.number().int().positive(),
        from: z.string().optional(),
        to: z.string().optional(),
      }),
      req.query,
    );
    res.json(await reports.partyLedger(query.partyId, dateRangeQuery(req).from, dateRangeQuery(req).to));
  });

  /** The sub-ledger behind one CoA group (level 3) or leaf (level 4). */
  app.get("/api/reports/account-ledger", requireAuth, async (req, res) => {
    const query = parseBody(
      z.object({ accountId: z.coerce.number().int().positive() }),
      req.query,
    );
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.accountLedger(query.accountId, from, to));
  });

  app.get("/api/reports/party-product-sales", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.partyProductSales(from, to));
  });

  app.get("/api/reports/party-product-purchases", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.partyProductPurchases(from, to));
  });

  app.get("/api/reports/cash-book", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.cashBook(from, to));
  });

  app.get("/api/reports/customer-recovery", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.customerRecovery(from, to));
  });

  /** Expenses for a period, per account, straight from the trial balance. */
  app.get("/api/reports/expenses", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.expenseReport(from, to));
  });

  /** Manual journal vouchers of a period, summed per account head. */
  app.get("/api/reports/journal-vouchers", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    res.json(await reports.journalVoucherReport(from, to));
  });

  app.get("/api/reports/party-ledger-all", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const showOpening = req.query.showOpening === "1" || req.query.showOpening === "true";
    const type = req.query.type;
    const partyType = type === "CUSTOMER" || type === "SUPPLIER" ? type : undefined;
    res.json(await reports.allPartyLedgers(from, to, { showOpening, partyType }));
  });

  app.get("/api/reports/trial-balance.csv", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const showUnpriced =
      req.query.showUnpriced === "1" || req.query.showUnpriced === "true";
    const showZero = req.query.showZero === "1" || req.query.showZero === "true";
    res.type("text/csv").send(
      await reports.trialBalanceCsv({ from, to, showUnpriced, showZero }),
    );
  });

  // "Export all reports" for one period (trial balance + P&L + balance sheet +
  // cash book) in a single CSV — the web counterpart of the desktop export of
  // every report for a month/year.
  app.get("/api/reports/export-all.csv", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const showUnpriced =
      req.query.showUnpriced === "1" || req.query.showUnpriced === "true";
    const showZero = req.query.showZero === "1" || req.query.showZero === "true";
    res.type("text/csv").send(
      await reports.exportAllCsv(
        { from, to, showUnpriced, showZero },
        (await customReports.build("PL", { from, to })).face,
        (await customReports.build("BS", { asAt: to })).bsFace,
      ),
    );
  });

  // --- custom P&L / balance sheet headings --------------------------------
  // `:kind` is `pl` or `bs`; templates live in settings, and an untouched
  // legacy P&L default upgrades on read.
  const customReportKind = (raw: unknown): CustomReportKind => {
    const value = String(raw ?? "").toLowerCase();
    if (value === "pl") return "PL";
    if (value === "bs") return "BS";
    throw new ValidationError("Unknown custom report. Use 'pl' or 'bs'.");
  };
  const customTemplateSchema = z.object({
    headings: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(40),
          name: z.string().trim().min(1).max(80),
          note: z.string().trim().max(20).optional(),
          bold: z.boolean().optional(),
          kind: z.enum(["accounts", "subtotal"]),
          basis: z.literal("opening").optional(),
          accountIds: z.array(z.coerce.number().int().min(-1)).max(500).default([]),
          excludedAccountIds: z
            .array(z.coerce.number().int().positive())
            .max(500)
            .default([]),
          parts: z
            .array(
              z.object({
                headingId: z.string().trim().min(1).max(40),
                sign: z.union([z.literal(1), z.literal(-1)]),
              }),
            )
            .max(100)
            .default([]),
        }),
      )
      .max(MAX_CUSTOM_HEADINGS),
  });
  const customReportOptions = (req: Request): { from?: string; to?: string; asAt?: string | null } => {
    const { from, to } = dateRangeQuery(req);
    return { from, to, asAt: asAtQuery(req) };
  };

  // Suffixed routes first: `/custom/:kind` would otherwise swallow `pl.csv`.
  app.get("/api/reports/custom/:kind.csv", requireAuth, async (req, res) => {
    const kind = customReportKind(req.params.kind);
    const includeDetail = req.query.detail !== "0";
    res
      .type("text/csv")
      .send(await customReports.customCsv(kind, customReportOptions(req), includeDetail));
  });

  app.get("/api/reports/custom/:kind.xlsx", requireAuth, async (req, res) => {
    const kind = customReportKind(req.params.kind);
    const includeDetail = req.query.detail !== "0";
    const file = await reportXlsx.custom(kind, customReportOptions(req), includeDetail);
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/custom/:kind", requireAuth, async (req, res) => {
    const kind = customReportKind(req.params.kind);
    res.json(await customReports.build(kind, customReportOptions(req)));
  });

  app.put("/api/reports/custom/:kind", requireAuth, async (req, res) => {
    const kind = customReportKind(req.params.kind);
    const body = parseBody(customTemplateSchema, req.body);
    res.json({ headings: await customReports.saveTemplate(kind, body) });
  });

  app.get("/api/reports/notes.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const kind = String(req.query.kind ?? "").toLowerCase() === "bs" ? "BS" : "PL";
    const file = await reportXlsx.notes({ from, to, asAt: asAtQuery(req), kind });
    sendXlsx(res, file.fileName, file.buffer);
  });

  // --- Excel (.xlsx) exports of the same reports --------------------------
  // One workbook per report, plus one workbook holding all four period reports.
  // The bytes come from the same services the on-screen tabs use, so a printed
  // workbook cannot disagree with the report it was printed from.
  const sendXlsx = (res: Response, fileName: string, buffer: Buffer): void => {
    // attachment() sets Content-Disposition and picks a type from the extension;
    // the explicit type() makes the Excel mime type certain.
    res.attachment(fileName);
    res.type(SHEET_MIME);
    res.send(buffer);
  };

  app.get("/api/reports/trial-balance.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const showUnpriced =
      req.query.showUnpriced === "1" || req.query.showUnpriced === "true";
    const file = await reportXlsx.trialBalance({ from, to, showUnpriced });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/export-all.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const showUnpriced =
      req.query.showUnpriced === "1" || req.query.showUnpriced === "true";
    const showZero =
      req.query.showZero === "1" || req.query.showZero === "true";
    const file = await reportXlsx.trialBalance({ from, to, showUnpriced, showZero });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/profit-and-loss.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.profitAndLoss({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/balance-sheet.xlsx", requireAuth, async (req, res) => {
    const file = await reportXlsx.balanceSheet({ kind: "balance-sheet", asAt: asAtQuery(req) });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/cash-book.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.cashBook({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/customer-recovery.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.customerRecovery({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/expenses.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.expenseReport({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/consumption-by-tag.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.tagConsumption({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/production-packing.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.productionPacking({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/boms.xlsx", requireAuth, async (_req, res) => {
    const file = await reportXlsx.boms();
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/account-ledger.xlsx", requireAuth, async (req, res) => {
    const query = parseBody(
      z.object({ accountId: z.coerce.number().int().positive() }),
      req.query,
    );
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.accountLedger({
      kind: "account-ledger",
      accountId: query.accountId,
      from,
      to,
    });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/party-ledger.xlsx", requireAuth, async (req, res) => {
    const query = parseBody(
      z.object({
        partyId: z.coerce.number().int().positive(),
        from: z.string().optional(),
        to: z.string().optional(),
      }),
      req.query,
    );
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.partyLedger({
      kind: "party-ledger",
      partyId: query.partyId,
      from,
      to,
    });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/export-all.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.all({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/party-ledger-all.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const showOpening = req.query.showOpening === "1" || req.query.showOpening === "true";
    const type = req.query.type;
    const partyType = type === "CUSTOMER" || type === "SUPPLIER" ? type : undefined;
    const file = await reportXlsx.allPartyLedgers({ from, to, showOpening, partyType });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/party-balances.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const kind = req.query.kind;
    if (kind !== "payables" && kind !== "receivables") {
      throw new ValidationError("kind must be 'payables' or 'receivables'.");
    }
    const file = await reportXlsx.partyBalances({ kind, from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/party-product-sales.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.partyProductSales({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  app.get("/api/reports/party-product-purchases.xlsx", requireAuth, async (req, res) => {
    const { from, to } = dateRangeQuery(req);
    const file = await reportXlsx.partyProductPurchases({ from, to });
    sendXlsx(res, file.fileName, file.buffer);
  });

  /** The Chart of Accounts (accounts by type, with party sub-ledgers) as PDF. */
  app.get("/api/reports/chart-of-accounts.pdf", requireAuth, async (_req, res) => {
    const file = await reportPdf.chartOfAccounts();
    res.attachment(file.fileName);
    res.type(PDF_MIME);
    res.send(file.buffer);
  });

  // Inventory workbook: the item list (id, code, name, stock, prices) as Excel.
  // Takes the same filters as GET /api/items, plus `stock=in|zero` so the
  // exported rows match what the Items page is showing.
  app.get("/api/items/export.xlsx", requireAuth, async (req, res) => {
    const type = req.query.type;
    const stock = req.query.stock;
    const file = await reportXlsx.inventory({
      activeOnly: activeOnlyFlag(req),
      search: searchFlag(req),
      itemType:
        type === "RAW_MATERIAL" || type === "PACKING_MATERIAL" || type === "FINISHED_GOOD"
          ? type
          : undefined,
      stock: stock === "in" || stock === "zero" ? stock : "all",
    });
    sendXlsx(res, file.fileName, file.buffer);
  });

  // --- administration: users, roles, settings ---------------------------
  app.get("/api/users", requireAuth, async (_req, res) => {
    res.json(await users.list());
  });

  app.post("/api/users", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        username: z.string().min(1),
        fullName: z.string().min(1),
        password: z.string().min(1),
        roleName: z.string().min(1),
        email: z.email().nullish(),
        isActive: z.boolean().optional(),
      }),
      req.body,
    );
    res.status(201).json(await users.create(body));
  });

  app.put("/api/users/:id", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        fullName: z.string().min(1),
        email: z.email().nullish(),
        roleName: z.string().min(1),
        isActive: z.boolean(),
        password: z.string().nullish(),
      }),
      req.body,
    );
    res.json(await users.update(Number(req.params.id), body));
  });

  app.post("/api/users/:id/reset-password", requireAuth, async (req, res) => {
    const body = parseBody(z.object({ newPassword: z.string().min(1) }), req.body);
    await users.resetPassword(Number(req.params.id), body.newPassword);
    res.json({ ok: true });
  });

  app.post("/api/auth/change-password", requireAuth, async (req, res) => {
    const session = (req as Request & { user?: Session }).user;
    if (!session) throw new UnauthorizedError("Missing or expired session.");
    const body = parseBody(
      z.object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(1),
      }),
      req.body,
    );
    await auth.changePassword(session.userId, body.currentPassword, body.newPassword);
    res.json({ ok: true });
  });

  app.get("/api/roles", requireAuth, async (_req, res) => {
    res.json(await users.roles());
  });

  // --- keyboard shortcuts (the desktop app's Shortcuts tab) ----------------
  app.get("/api/settings/shortcuts", requireAuth, async (_req, res) => {
    res.json(await settings.listShortcuts(companyId));
  });

  app.put("/api/settings/shortcuts/:actionId", requireAuth, async (req, res) => {
    const body = parseBody(z.object({ sequence: z.string().min(1) }), req.body);
    res.json(await settings.updateShortcut(companyId, String(req.params.actionId), body.sequence));
  });

  // Registered before `/api/settings/:group` so "shortcuts" is not read as a group.
  app.delete("/api/settings/shortcuts/:actionId", requireAuth, async (req, res) => {
    res.json(await settings.resetShortcut(companyId, String(req.params.actionId)));
  });

  app.delete("/api/settings/shortcuts", requireAuth, async (_req, res) => {
    res.json({ removed: await settings.resetAllShortcuts(companyId) });
  });

  // --- read-only database connection info (the desktop app's Database tab) --
  app.get("/api/settings/database", requireAuth, async (_req, res) => {
    res.json(await settings.databaseInfo());
  });

  app.get("/api/settings", requireAuth, async (req, res) => {
    const group = typeof req.query.group === "string" && req.query.group ? req.query.group : undefined;
    res.json(
      group ? await settings.getGroup(companyId, group) : await settings.getAll(companyId),
    );
  });

  app.put("/api/settings", requireAuth, async (req, res) => {
    const body = parseBody(
      z.object({
        group: z.string().min(1),
        settings: z.record(z.string(), z.unknown()),
      }),
      req.body,
    );
    res.json(await settings.setGroup(companyId, body.group, body.settings));
  });

  app.delete("/api/settings/:group", requireAuth, async (req, res) => {
    const group = String(req.params.group);
    const removed = await settings.deleteGroup(companyId, group);
    res.json({ group, removed });
  });

  // --- audit trail / restore ---------------------------------------------
  app.get("/api/audit/deleted", requireAuth, async (_req, res) => {
    res.json(await restore.listDeleted());
  });

  app.post("/api/audit/:id/restore", requireAuth, async (req, res) => {
    const user = (req as Request & { user?: Session }).user;
    res.json(await restore.restore(Number(req.params.id), user?.userId ?? null));
  });

  // --- built client (single-process production mode) ----------------------
  // Only mounted when a build is configured *and* present, so a development
  // run (Vite serves the client) is never affected and a missing build degrades
  // to an API-only server instead of a confusing 404 on every page.
  const clientDir = options.clientDir ?? null;
  const clientIndex = clientDir ? path.join(clientDir, "index.html") : null;
  if (clientDir && clientIndex) {
    if (existsSync(clientIndex)) {
      app.use(
        express.static(clientDir, {
          index: false,
          setHeaders: (res, filePath) => {
            // Vite writes content-hashed filenames under assets/, so those are
            // safe to cache forever; index.html must always be revalidated or
            // clients keep loading a stale bundle after a deploy.
            const immutable = filePath.split(path.sep).includes("assets");
            res.setHeader(
              "cache-control",
              immutable ? "public, max-age=31536000, immutable" : "no-cache",
            );
          },
        }),
      );
      // SPA fallback: a GET that is not an API call returns index.html (this
      // also serves `/`, because static is mounted with `index: false`). Written
      // as a RegExp because Express 5 (path-to-regexp v8) rejects a bare "*".
      app.get(/^\/(?!api\/).*/, (_req, res) => {
        // The shell must never be cached by the browser, otherwise a deploy
        // keeps serving the previous bundle. `cacheControl: false` stops
        // sendFile() from overwriting this with its own `max-age=0` default.
        res.setHeader("cache-control", "no-cache");
        res.sendFile(clientIndex, { cacheControl: false });
      });
      console.log(`[client] serving the built client from ${clientDir}`);
    } else {
      console.warn(`[client] no build found at ${clientIndex} — serving the API only.`);
    }
  }

  // --- error handling ----------------------------------------------------
  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Unknown endpoint." } });
  });

  /**
   * Global HTTP error middleware. Express only enters this handler for errors
   * passed to `next()` or thrown inside an async route handler, so a fatal
   * database fault that escapes a route lands here rather than crashing the
   * process. `AppError` subclasses map to their intended HTTP status;
   * `DatabaseError` always surfaces as 500 because connection drops are not
   * client-correctable.
   */
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const timestamp = new Date().toISOString();
    if (err instanceof AppError) {
      // Structured log so an incident can be traced back to a specific request
      // window without piecing together the prose response body.
      console.error(
        `[${timestamp}] HTTP ${err.status} ${err.code}: ${err.message}`,
        err.details ? String(err.details) : "",
      );
      res.status(err.status).json({
        error: { code: err.code, message: err.message, details: err.details },
      });
      return;
    }

    // Unknown failure: log with a timestamp and return a safe 500.
    console.error(`[${timestamp}] internal error:`, err);
    res.status(500).json({
      error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred." },
    });
  });

  return app;
}
