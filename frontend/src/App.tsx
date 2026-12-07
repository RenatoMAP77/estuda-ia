import { useCallback, useEffect, useRef, useState } from 'react'
import { Answer, api, ApiError, Doc, EDITION, SessionInfo, Source, where } from './api'
import { onEngineStatus, type EngineStatus } from './api.edge'

type ChatItem =
  | { role: 'user'; text: string; id: string }
  | { role: 'assistant'; data: Answer; id: string; fb?: 'util' | 'nao_util' }
  | { role: 'error'; text: string; id: string; limit?: boolean }

const STATUS_LABEL: Record<Doc['status'], string> = {
  aguardando: 'Aguardando', processando: 'Processando…', concluido: 'Pronto', erro: 'Erro',
}
const REASONS: [string, string][] = [
  ['sem_fonte', 'Sem fonte'], ['fonte_inadequada', 'Fonte inadequada'], ['incorreta', 'Incorreta'],
  ['incompleta', 'Incompleta'], ['outro', 'Outro'],
]
const uid = () => Math.random().toString(36).slice(2)

function errMsg(e: unknown) {
  if (e instanceof ApiError) return e.corrId ? `${e.message} (código ${e.corrId})` : e.message
  return 'Erro inesperado. Tente novamente.'
}

/* ------------------------------------------------------------------ visualização do trecho */
function SourceDialog({ chunkId, onClose }: { chunkId: number | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [data, setData] = useState<{ content: string; page: number | null; section: string | null; filename: string } | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    if (chunkId == null) return
    setData(null); setErr('')
    ref.current?.showModal()
    api.chunk(chunkId).then(setData).catch(e => setErr(errMsg(e)))
  }, [chunkId])
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="src-title" className="dialog">
      <div className="dialog-head">
        <h2 id="src-title">{data ? where(data) : 'Trecho original'}</h2>
        <button className="btn ghost" onClick={() => ref.current?.close()} aria-label="Fechar trecho">Fechar ✕</button>
      </div>
      {err && <p role="alert" className="error">{err}</p>}
      {!data && !err && <p>Carregando trecho…</p>}
      {data && <blockquote className="chunk">{data.content}</blockquote>}
    </dialog>
  )
}

function SourceLink({ s, label, onOpen }: { s: Source; label?: string; onOpen: (id: number) => void }) {
  return (
    <button className="cite" onClick={() => onOpen(s.chunk_id)} title="Ver o trecho original">
      {label ? <b>{label}</b> : null} {where(s)}
    </button>
  )
}

/* ------------------------------------------------------------------ materiais */
function Materials({ docs, refresh, onError }: { docs: Doc[]; refresh: () => void; onError: (m: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState<{ filename: string; accepted: boolean; error?: string }[]>([])
  const input = useRef<HTMLInputElement>(null)

  const send = async (files: File[]) => {
    if (!files.length) return
    setBusy(true); setReport([])
    try { setReport((await api.upload(files)).results) } catch (e) { onError(errMsg(e)) }
    setBusy(false); refresh()
    if (input.current) input.current.value = ''
  }
  const sample = async () => {
    setBusy(true); setReport([])
    try { setReport((await api.loadSample()).results) } catch (e) { onError(errMsg(e)) }
    setBusy(false); refresh()
  }
  const remove = async (d: Doc) => {
    if (!confirm(`Excluir “${d.filename}”? O arquivo, os trechos indexados e o histórico da conversa serão apagados definitivamente.`)) return
    try { await api.deleteDoc(d.id) } catch (e) { onError(errMsg(e)) }
    refresh()
  }

  return (
    <section className="card" aria-labelledby="mat-title">
      <h2 id="mat-title">1. Seus materiais</h2>
      <p className="hint">PDF com texto, TXT ou Markdown · até 15 MB por arquivo · até 10 arquivos.</p>
      <label className="btn primary file-btn">
        <input ref={input} type="file" multiple accept=".pdf,.txt,.md,.markdown"
          onChange={e => send(Array.from(e.target.files || []))} disabled={busy} />
        {busy ? 'Enviando…' : 'Escolher arquivos'}
      </label>
      <button className="btn" onClick={sample} disabled={busy}>Usar material de exemplo (Enem 2023)</button>
      <p className="hint">Quer testar o envio? <a href="/sample/Enem2023_Dia1_Caderno1_Azul_INEP.pdf" download>Baixe o PDF do exemplo</a> (INEP, 7 MB) e envie-o acima.</p>
      {report.length > 0 && (
        <ul className="report" role="status">
          {report.map((r, i) => (
            <li key={i} className={r.accepted ? 'ok' : 'error'}>
              {r.accepted ? '✓' : '✕'} {r.filename}{r.error ? `: ${r.error}` : ': enviado'}
            </li>
          ))}
        </ul>
      )}
      <ul className="docs" aria-live="polite">
        {docs.length === 0 && <li className="hint">Nenhum material ainda.</li>}
        {docs.map(d => (
          <li key={d.id} className="doc">
            <div>
              <span className="doc-name">{d.filename}</span>
              <span className={`badge ${d.status}`}>{STATUS_LABEL[d.status]}</span>
              {d.status === 'concluido' && <span className="hint"> {d.pages && d.kind === 'pdf' ? `${d.pages} pág. · ` : ''}{d.n_chunks} trechos</span>}
              {d.error && <p className="error small">{d.error}</p>}
            </div>
            <button className="btn ghost small" onClick={() => remove(d)} aria-label={`Excluir ${d.filename}`}>Excluir</button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/* ------------------------------------------------------------------ chat */
function Chat({ ready, pending, openSource }: { ready: boolean; pending: boolean; openSource: (id: number) => void }) {
  const [items, setItems] = useState<ChatItem[]>([])
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  const [reasonFor, setReasonFor] = useState<string | null>(null)
  const end = useRef<HTMLDivElement>(null)

  useEffect(() => {
    api.history().then(h => {
      const out: ChatItem[] = []
      h.messages.forEach((m: any) => {
        if (m.role === 'user') out.push({ role: 'user', text: m.text, id: m.id })
        else out.push({ role: 'assistant', id: m.id, data: { ...m, message_id: m.id } })
      })
      setItems(out)
    }).catch(() => {})
  }, [])
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }) }, [items, busy])

  const send = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const question = q.trim()
    if (!question || busy) return
    setItems(it => [...it, { role: 'user', text: question, id: uid() }]); setQ(''); setBusy(true)
    try {
      const a = await api.ask(question)
      setItems(it => [...it, { role: 'assistant', data: a, id: a.message_id || uid() }])
    } catch (err) {
      setItems(it => [...it, { role: 'error', text: errMsg(err), id: uid(), limit: err instanceof ApiError && err.status === 429 }])
    }
    setBusy(false)
  }
  const clear = async () => {
    if (!confirm('Iniciar nova conversa? O histórico atual será apagado (seus materiais continuam).')) return
    await api.clearHistory().catch(() => {}); setItems([])
  }
  const rate = async (it: ChatItem, useful: boolean, reason?: string) => {
    if (it.role !== 'assistant' || !it.data.message_id) return
    try {
      await api.feedback(it.data.message_id, useful, reason)
      setItems(all => all.map(x => x.id === it.id ? { ...x, fb: useful ? 'util' : 'nao_util' } as ChatItem : x))
      setReasonFor(null)
    } catch (e) { alert(errMsg(e)) }
  }

  return (
    <div className="chat">
      <div className="chat-tools">
        <button className="btn ghost small" onClick={clear} disabled={!items.length}>Nova conversa (limpar histórico)</button>
      </div>
      <div className="messages" aria-live="polite" aria-relevant="additions">
        {items.length === 0 && (
          <p className="hint center">{ready ? 'Faça uma pergunta sobre os seus materiais. Ex.: “Qual foi o objetivo da alteração do lema olímpico?”'
            : pending ? 'Aguarde o processamento dos materiais para começar a perguntar.' : 'Envie um material para começar.'}</p>
        )}
        {items.map(it => it.role === 'user' ? (
          <div key={it.id} className="msg user"><span className="sr-only">Você perguntou: </span>{it.text}</div>
        ) : it.role === 'error' ? (
          <div key={it.id} className={`msg ${it.limit ? 'limit' : 'error'}`} role="alert">
            <strong>{it.limit ? 'Limite de uso atingido' : 'Falha técnica'}</strong><br />{it.text}
          </div>
        ) : (
          <div key={it.id} className={`msg bot ${it.data.refused ? 'refused' : ''}`}>
            <span className="sr-only">EstudaIA respondeu: </span>
            {it.data.refused ? (
              <p><strong>Sem evidência nos seus materiais.</strong> {it.data.answer}</p>
            ) : (
              <p>{it.data.sentences.map((s, i) => (
                <span key={i}>{s.text}{' '}{s.refs.map(r => (
                  <button key={r} className="ref" aria-label={`Ver fonte ${r}`}
                    onClick={() => { const c = it.data.citations.find(c => c.n === r); if (c) openSource(c.chunk_id) }}>[{r}]</button>
                ))}{' '}</span>
              ))}</p>
            )}
            {it.data.citations.length > 0 && (
              <div className="sources"><span className="hint">Fontes:</span>
                {it.data.citations.map(c => <SourceLink key={c.n} s={c} label={`[${c.n}]`} onOpen={openSource} />)}
              </div>
            )}
            {it.data.message_id && (
              <div className="feedback">
                {it.fb ? <span className="hint">Obrigado pela avaliação ({it.fb === 'util' ? 'útil' : 'não útil'}).</span> : reasonFor === it.id ? (
                  <span role="group" aria-label="Motivo da avaliação negativa">
                    <span className="hint">Motivo: </span>
                    {REASONS.map(([k, l]) => <button key={k} className="btn ghost small" onClick={() => rate(it, false, k)}>{l}</button>)}
                  </span>
                ) : (
                  <>
                    <button className="btn ghost small" onClick={() => rate(it, true)}>👍 Útil</button>
                    <button className="btn ghost small" onClick={() => setReasonFor(it.id)}>👎 Não útil</button>
                  </>
                )}
              </div>
            )}
          </div>
        ))}
        {busy && <div className="msg bot pending" role="status">Buscando nos seus materiais e redigindo a resposta…</div>}
        <div ref={end} />
      </div>
      <form className="ask" onSubmit={send}>
        <label htmlFor="q" className="sr-only">Sua pergunta</label>
        <textarea id="q" value={q} onChange={e => setQ(e.target.value)} rows={2} maxLength={1000}
          placeholder={ready ? 'Digite sua pergunta (Enter envia, Shift+Enter quebra linha)' : 'Aguardando materiais processados…'}
          disabled={!ready || busy}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }} />
        <button className="btn primary" type="submit" disabled={!ready || busy || !q.trim()}>Enviar</button>
      </form>
    </div>
  )
}

/* ------------------------------------------------------------------ resumo */
function Summary({ docs, openSource }: { docs: Doc[]; openSource: (id: number) => void }) {
  const ready = docs.filter(d => d.status === 'concluido')
  const [mode, setMode] = useState<'doc' | 'tema'>('doc')
  const [docId, setDocId] = useState('')
  const [theme, setTheme] = useState('')
  const [level, setLevel] = useState('medio')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [res, setRes] = useState<Awaited<ReturnType<typeof api.summary>> | null>(null)
  useEffect(() => { if (!docId && ready[0]) setDocId(ready[0].id) }, [ready, docId])

  const run = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(''); setRes(null)
    try { setRes(await api.summary(level, mode === 'doc' ? docId : undefined, mode === 'tema' ? theme : undefined)) }
    catch (x) { setErr(errMsg(x)) }
    setBusy(false)
  }
  return (
    <div>
      <form onSubmit={run} className="form">
        <fieldset><legend>Resumir</legend>
          <label><input type="radio" name="sm" checked={mode === 'doc'} onChange={() => setMode('doc')} /> um documento</label>
          <label><input type="radio" name="sm" checked={mode === 'tema'} onChange={() => setMode('tema')} /> um tema</label>
        </fieldset>
        {mode === 'doc' ? (
          <label>Documento
            <select value={docId} onChange={e => setDocId(e.target.value)}>
              {ready.map(d => <option key={d.id} value={d.id}>{d.filename}</option>)}
            </select></label>
        ) : (
          <label>Tema<input value={theme} onChange={e => setTheme(e.target.value)} maxLength={300} placeholder="Ex.: lema olímpico" required /></label>
        )}
        <fieldset><legend>Nível de detalhe</legend>
          {[['curto', 'Curto'], ['medio', 'Médio'], ['detalhado', 'Detalhado']].map(([v, l]) => (
            <label key={v}><input type="radio" name="lv" checked={level === v} onChange={() => setLevel(v)} /> {l}</label>
          ))}
        </fieldset>
        <button className="btn primary" disabled={busy || !ready.length}>{busy ? 'Gerando resumo…' : 'Gerar resumo'}</button>
      </form>
      {err && <p role="alert" className="error">{err}</p>}
      {res && (
        <div className="result" aria-live="polite">
          {res.refused ? <p className="refused">{res.message}</p> : (
            <>
              {res.used_chunks < res.total_chunks && <p className="hint">Resumo baseado em {res.used_chunks} de {res.total_chunks} trechos, distribuídos ao longo do material (limite de uso do modelo).</p>}
              <ul className="points">{res.points.map((p, i) => (
                <li key={i}>{p.text}<div className="sources">{p.sources.map((s, j) => <SourceLink key={j} s={s} onOpen={openSource} />)}</div></li>
              ))}</ul>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ questionário */
function Quiz({ ready, openSource }: { ready: boolean; openSource: (id: number) => void }) {
  const [n, setN] = useState(5)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [quiz, setQuiz] = useState<Awaited<ReturnType<typeof api.quiz>> | null>(null)
  const [answers, setAnswers] = useState<(number | null)[]>([])
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.submitQuiz>> | null>(null)
  const L = 'ABCDE'

  const gen = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(''); setQuiz(null); setResult(null)
    try { const q = await api.quiz(n); setQuiz(q); setAnswers(q.questions.map(() => null)) } catch (x) { setErr(errMsg(x)) }
    setBusy(false)
  }
  const submit = async () => {
    if (!quiz) return
    if (answers.some(a => a === null) && !confirm('Há questões sem resposta. Enviar mesmo assim?')) return
    try { setResult(await api.submitQuiz(quiz.quiz_id, answers)) } catch (x) { setErr(errMsg(x)) }
  }
  return (
    <div>
      <form onSubmit={gen} className="form inline">
        <label>Número de questões
          <input type="number" min={5} max={10} value={n} onChange={e => setN(Math.max(5, Math.min(10, +e.target.value || 5)))} /></label>
        <button className="btn primary" disabled={busy || !ready}>{busy ? 'Gerando e validando questões…' : 'Gerar questionário'}</button>
      </form>
      {err && <p role="alert" className="error">{err}</p>}
      {quiz && (
        <div className="quiz">
          {quiz.questions.map((q, i) => {
            const r = result?.results[i]
            return (
              <fieldset key={q.n} className={`question ${r ? (r.correct ? 'right' : 'wrong') : ''}`}>
                <legend>{q.n}. {q.stem}</legend>
                {q.options.map((o, j) => (
                  <label key={j} className={r && j === r.correct_index ? 'correct-opt' : ''}>
                    <input type="radio" name={`q${i}`} disabled={!!result} checked={answers[i] === j}
                      onChange={() => setAnswers(a => a.map((x, k) => k === i ? j : x))} /> <b>{L[j]})</b> {o}
                  </label>
                ))}
                {r && (
                  <div className="explain" role="status">
                    <strong>{r.correct ? 'Correta.' : `Incorreta. Resposta: ${L[r.correct_index]}.`}</strong> {r.explanation}
                    <div className="sources"><SourceLink s={r.source} label="Fonte:" onOpen={openSource} /></div>
                  </div>
                )}
              </fieldset>
            )
          })}
          {!result ? <button className="btn primary" onClick={submit}>Enviar respostas</button>
            : <p className="score" role="status">Você acertou {result.score} de {result.total}.</p>}
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ modelos locais (edição web) */
function EngineBanner() {
  const [st, setSt] = useState<EngineStatus | null>(null)
  const [dl, setDl] = useState<Record<string, { loaded: number; total: number }>>({})
  useEffect(() => onEngineStatus(s => {
    if (s.phase === 'download') setDl(d => ({ ...d, [`${s.model}:${s.total}`]: { loaded: s.loaded, total: s.total } }))
    setSt(s)
  }), [])
  if (!st || st.phase === 'ready') return null
  if (st.phase === 'indexing') return <p className="hint banner-info" role="status">Indexando material neste navegador: {st.done} de {st.total} trechos…</p>
  if (st.phase === 'error') return <p role="alert" className="error banner">Não foi possível carregar os modelos de busca neste navegador ({st.message}). Recarregue a página; se persistir, use um navegador atualizado (Chrome, Edge ou Firefox) em um computador.</p>
  const files = Object.values(dl)
  const loaded = files.reduce((a, f) => a + f.loaded, 0), total = files.reduce((a, f) => a + f.total, 0)
  const pct = total ? Math.min(100, Math.round(100 * loaded / total)) : 0
  const big = total > 5e6
  return (
    <div className="hint banner-info" role="status" aria-live="polite">
      Preparando os modelos de busca no seu navegador{big ? ` (${Math.round(loaded / 1e6)} de ${Math.round(total / 1e6)} MB, ${pct}%)` : ''}.
      Na primeira visita isso leva alguns minutos; depois fica guardado no navegador.
      {big && <progress max={100} value={pct} aria-label="Progresso do download dos modelos" />}
    </div>
  )
}

/* ------------------------------------------------------------------ app */
export default function App() {
  const [session, setSession] = useState<SessionInfo | null | undefined>(undefined)
  const [docs, setDocs] = useState<Doc[]>([])
  const [tab, setTab] = useState<'chat' | 'resumo' | 'quiz'>('chat')
  const [source, setSource] = useState<number | null>(null)
  const [toast, setToast] = useState('')

  useEffect(() => { api.getSession().then(setSession).catch(() => setSession(null)) }, [])
  const refresh = useCallback(() => {
    api.listDocs().then(r => setDocs(r.documents)).catch(e => {
      if (e instanceof ApiError && e.status === 401) setSession(null)
    })
  }, [])
  useEffect(() => { if (session) refresh() }, [session, refresh])
  const pending = docs.some(d => d.status === 'aguardando' || d.status === 'processando')
  useEffect(() => {
    if (!pending) return
    const t = setInterval(refresh, 2000)
    return () => clearInterval(t)
  }, [pending, refresh])

  const start = async () => {
    try { setSession(await api.startSession()) } catch (e) { setToast(errMsg(e)) }
  }
  const end = async () => {
    if (!confirm('Encerrar a sessão e excluir definitivamente todos os seus arquivos, trechos indexados, histórico e questionários?')) return
    try { await api.endSession() } catch { /* sessão já expirada */ }
    setSession(null); setDocs([])
  }
  const ready = docs.some(d => d.status === 'concluido')

  if (session === undefined) return <main className="center-page"><p>Carregando…</p></main>

  return (
    <>
      <a href="#main" className="skip">Pular para o conteúdo</a>
      <header className="top">
        <div className="brand"><span className="logo" aria-hidden>E</span> EstudaIA</div>
        {session && (
          <div className="session">
            <span className="hint">Sessão anônima · seus dados expiram em {new Date(session.expires_at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</span>
            <button className="btn danger small" onClick={end}>Encerrar e excluir tudo</button>
          </div>
        )}
      </header>
      {session && EDITION === 'edge' && <EngineBanner />}
      {toast && <p role="alert" className="error banner" onClick={() => setToast('')}>{toast}</p>}
      <main id="main">
        {!session ? (
          <section className="welcome card">
            <h1>Estude com os seus próprios materiais</h1>
            <p>Envie apostilas, resumos ou provas (PDF com texto, TXT ou Markdown) e pergunte. O EstudaIA responde <strong>somente com base nesses materiais</strong> e mostra de onde tirou cada informação. Também gera resumos e questionários.</p>
            <ul className="notice">
              <li><strong>Sem cadastro:</strong> a sessão é anônima e fica só neste navegador.</li>
              <li><strong>Retenção de 24 horas:</strong> arquivos, trechos e conversas são apagados automaticamente após 24 h, ou na hora, quando você clicar em “Encerrar e excluir tudo”.</li>
              <li><strong>Finalidade:</strong> seus arquivos são usados apenas para responder às suas perguntas nesta sessão e nunca para treinar modelos.</li>
              {EDITION === 'edge' ? (
                <li><strong>Processamento:</strong> a leitura dos arquivos, a busca e a verificação das respostas rodam <strong>no seu navegador</strong>; os arquivos não são enviados a nenhum servidor. Apenas os trechos mais relevantes de cada pergunta são enviados a um provedor de modelo de linguagem (Groq, EUA) para redigir a resposta. Na primeira visita o navegador baixa os modelos de busca (~400 MB, uma única vez).</li>
              ) : (
                <li><strong>Processamento:</strong> a busca nos documentos roda no nosso servidor. Apenas os trechos mais relevantes de cada pergunta são enviados a um provedor de modelo de linguagem (Groq, EUA), configurado sem retenção.</li>
              )}
              <li><strong>Limites:</strong> o assistente pode errar; confira sempre as fontes citadas. Quando não houver evidência nos materiais, ele dirá isso em vez de inventar.</li>
            </ul>
            <button className="btn primary big" onClick={start}>Iniciar sessão de estudo</button>
          </section>
        ) : (
          <div className="layout">
            <Materials docs={docs} refresh={refresh} onError={setToast} />
            <section className="card work" aria-labelledby="work-title">
              <h2 id="work-title" className="sr-only">2. Estudar</h2>
              <div role="tablist" aria-label="Modo de estudo" className="tabs">
                {([['chat', 'Perguntar'], ['resumo', 'Resumo'], ['quiz', 'Questionário']] as const).map(([k, l]) => (
                  <button key={k} role="tab" id={`tab-${k}`} aria-selected={tab === k} aria-controls={`panel-${k}`}
                    className={tab === k ? 'tab active' : 'tab'} onClick={() => setTab(k)}>{l}</button>
                ))}
              </div>
              <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="panel">
                {tab === 'chat' && <Chat ready={ready} pending={pending} openSource={setSource} />}
                {tab === 'resumo' && <Summary docs={docs} openSource={setSource} />}
                {tab === 'quiz' && <Quiz ready={ready} openSource={setSource} />}
              </div>
            </section>
          </div>
        )}
      </main>
      <footer className="foot">EstudaIA v{EDITION === 'edge' ? '1.1 (edição web)' : '1.0'} · <a href="https://github.com/RenatoMAP77/estuda-ia">código-fonte</a> · Time de Engenharia de IA 30 · PUC Minas · Tópicos em Computação I</footer>
      <SourceDialog chunkId={source} onClose={() => setSource(null)} />
    </>
  )
}
