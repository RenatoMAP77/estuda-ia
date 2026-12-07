// Armazenamento da função de borda: um Durable Object com SQLite (incluído no plano gratuito do Workers).
// Guarda só contadores diários de cota e eventos anônimos de métricas: nunca texto de documentos ou conversas.
import { DurableObject } from 'cloudflare:workers'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, key));
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, corr_id TEXT, anon_session TEXT, kind TEXT NOT NULL,
  ok INTEGER, latency_ms INTEGER, cited INTEGER, refused INTEGER, tokens INTEGER, rating TEXT, reason TEXT,
  error TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);`

export class Store extends DurableObject {
  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env)
    ctx.storage.sql.exec(SCHEMA)
  }

  /** Executa uma instrução parametrizada e devolve as linhas (as instruções vêm só do código da função). */
  run(sql: string, ...params: (string | number | null)[]): Record<string, string | number | null>[] {
    return this.ctx.storage.sql.exec(sql, ...params).toArray() as Record<string, string | number | null>[]
  }

  /** Retenção das métricas anônimas: 90 dias. */
  async alarm() {
    this.run("DELETE FROM events WHERE ts < ?", new Date(Date.now() - 90 * 86400000).toISOString())
    this.run("DELETE FROM usage WHERE day < ?", new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10))
    await this.ctx.storage.setAlarm(Date.now() + 86400000)
  }

  async ensureAlarm() {
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 86400000)
  }
}
