import { sql } from "drizzle-orm";
import { blob, customType, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { decryptText, encryptText } from "./cipher";

const now = sql`(CURRENT_TIMESTAMP)`;

/**
 * Text that is encrypted in the database and plain everywhere in the app: Drizzle
 * encrypts it on every insert and update and decrypts it on every read.
 * The SQL type stays TEXT, so switching a column needs no migration, and rows
 * saved before still read fine (run `npm run db:encrypt` to encrypt them).
 * SQL cannot compare, search or sort these columns: do that in JavaScript.
 */
const encryptedText = customType({
  dataType: () => "text",
  toDriver: (value) => encryptText(value),
  fromDriver: (value) => decryptText(value),
});

export const groups = sqliteTable("groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: encryptedText("name").notNull().unique(),
  paymentType: text("payment_type"),
  paymentMethod: text("payment_method"),
  createdAt: text("created_at").notNull().default(now),
});

export const companies = sqliteTable(
  "companies",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: encryptedText("name").notNull(),
    website: encryptedText("website"),
    groupId: integer("group_id").references(() => groups.id, { onDelete: "set null" }),
    paymentType: text("payment_type"),
    paymentMethod: text("payment_method"),
    currency: text("currency"),
    digirdpEmail: encryptedText("digirdp_email"),
    providerPassword: text("provider_password"),
    digirdpPassword: text("digirdp_password"),
    rdpHost: encryptedText("rdp_host"),
    rdpUsername: encryptedText("rdp_username"),
    domainStart: text("domain_start"),
    domainEnd: text("domain_end"),
    domainClosedAt: text("domain_closed_at"),
    domainPrice: real("domain_price"),
    domainCurrency: text("domain_currency"),
    hostingStart: text("hosting_start"),
    hostingEnd: text("hosting_end"),
    hostingClosedAt: text("hosting_closed_at"),
    hostingPrice: real("hosting_price"),
    hostingCurrency: text("hosting_currency"),
    rdpStart: text("rdp_start"),
    rdpRenewal: text("rdp_renewal"),
    rdpClosedAt: text("rdp_closed_at"),
    rdpPrice: real("rdp_price"),
    rdpCurrency: text("rdp_currency"),
    notes: encryptedText("notes"),
    createdAt: text("created_at").notNull().default(now),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (table) => [index("companies_group_idx").on(table.groupId)],
);

export const companyNames = sqliteTable(
  "company_names",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    companyId: integer("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: encryptedText("name").notNull(),
    changedAt: text("changed_at").notNull().default(now),
  },
  (table) => [index("company_names_company_idx").on(table.companyId)],
);

export const reminderLog = sqliteTable(
  "reminder_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    companyId: integer("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    service: text("service").notNull(),
    dueDate: text("due_date").notNull(),
    threshold: integer("threshold").notNull(),
    sentAt: text("sent_at").notNull().default(now),
  },
  (table) => [uniqueIndex("reminder_log_unique").on(table.companyId, table.service, table.dueDate, table.threshold)],
);

export const digestLog = sqliteTable(
  "digest_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    day: text("day").notNull(),
    round: text("round").notNull(),
    items: integer("items").notNull().default(0),
    sentAt: text("sent_at").notNull().default(now),
  },
  (table) => [uniqueIndex("digest_log_unique").on(table.day, table.round)],
);

export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  notifyEmail: encryptedText("notify_email"),
  reminderDays: text("reminder_days", { mode: "json" }).notNull().default(sql`'[30,14,7,3,1,0]'`),
  remindersEnabled: integer("reminders_enabled", { mode: "boolean" }).notNull().default(true),
  graceDays: integer("grace_days").notNull().default(6),
  currency: text("currency").notNull().default("GBP"),
  usdtRate: real("usdt_rate").notNull().default(1.35),
  rates: text("rates", { mode: "json" }).notNull().default(sql`'{}'`),
  ratesUpdatedAt: text("rates_updated_at"),
  servicePrices: text("service_prices", { mode: "json" }).notNull().default(sql`'{}'`),
  gasFees: text("gas_fees", { mode: "json" }).notNull().default(sql`'{}'`),
  gasCurrency: text("gas_currency"),
});

export const loginAttempts = sqliteTable(
  "login_attempts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    ip: text("ip").notNull(),
    attemptedAt: integer("attempted_at").notNull(),
  },
  (table) => [index("login_attempts_ip_idx").on(table.ip, table.attemptedAt)],
);

export const transferLink = sqliteTable("transfer_link", {
  id: integer("id").primaryKey(),
  key: text("key").notNull(),
  rotatedAt: integer("rotated_at").notNull(),
  autoDelete: integer("auto_delete", { mode: "boolean" }).notNull().default(true),
});

export const transferChats = sqliteTable(
  "transfer_chats",
  {
    id: text("id").primaryKey(),
    name: encryptedText("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    ip: text("ip"),
    location: encryptedText("location"),
    userAgent: encryptedText("user_agent"),
    blocked: integer("blocked", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    activeAt: integer("active_at").notNull(),
    guestSeenAt: integer("guest_seen_at"),
    adminSeenAt: integer("admin_seen_at"),
    guestTypingAt: integer("guest_typing_at"),
    adminTypingAt: integer("admin_typing_at"),
    guestReadId: integer("guest_read_id").notNull().default(0),
    adminReadId: integer("admin_read_id").notNull().default(0),
    notifiedAt: integer("notified_at"),
    /** Set when the admin deletes the chat. It stays restorable until purged TRASH_DAYS later. */
    deletedAt: integer("deleted_at"),
  },
  (table) => [index("transfer_chats_active_idx").on(table.activeAt), index("transfer_chats_ip_idx").on(table.ip, table.createdAt)],
);

export const transferFiles = sqliteTable(
  "transfer_files",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id").notNull(),
    sender: text("sender").notNull(),
    name: encryptedText("name").notNull(),
    type: text("type").notNull(),
    size: integer("size").notNull(),
    chunkSize: integer("chunk_size").notNull(),
    chunkCount: integer("chunk_count").notNull(),
    status: text("status").notNull().default("uploading"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    /** Set when the bytes are in the storage bucket rather than in transfer_chunks. */
    uploadId: text("upload_id"),
  },
  (table) => [index("transfer_files_chat_idx").on(table.chatId), index("transfer_files_expires_idx").on(table.expiresAt)],
);

export const transferChunks = sqliteTable(
  "transfer_chunks",
  {
    fileId: text("file_id").notNull(),
    index: integer("idx").notNull(),
    data: blob("data", { mode: "buffer" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.fileId, table.index] })],
);

/** File bytes that passed through the app, per day (days since 1970). */
export const transferRelay = sqliteTable("transfer_relay", {
  day: integer("day").primaryKey(),
  bytes: integer("bytes").notNull(),
});

export const transferMessages = sqliteTable(
  "transfer_messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    chatId: text("chat_id").notNull(),
    sender: text("sender").notNull(),
    body: text("body"),
    fileId: text("file_id"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("transfer_messages_chat_idx").on(table.chatId, table.id)],
);
