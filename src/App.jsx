import { useState, useCallback, useMemo, useRef, useEffect } from "react";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const STATUS_COLOR = (s) => !s ? "#6b7280" : s < 200 ? "#a78bfa" : s < 300 ? "#34d399" : s < 400 ? "#60a5fa" : s < 500 ? "#fbbf24" : "#f87171";
const STATUS_BG    = (s) => !s ? "#1f2937" : s < 200 ? "#2e1065" : s < 300 ? "#064e3b" : s < 400 ? "#1e3a5f" : s < 500 ? "#451a03" : "#450a0a";
const fmt      = (ms) => ms >= 1000 ? `${(ms/1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
const fmtBytes = (b)  => !b || b < 0 ? "—" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b/1024).toFixed(1)} KB` : `${(b/1048576).toFixed(2)} MB`;
const METHOD_COLOR = { GET:"#60a5fa", POST:"#34d399", PUT:"#fbbf24", PATCH:"#fb923c", DELETE:"#f87171", OPTIONS:"#a78bfa", HEAD:"#94a3b8" };

const FLAG_RULES = [
  { key:"error5xx", label:"5xx Error",  color:"#f87171", bg:"#450a0a", test: e => (e.response?.status||0) >= 500 },
  { key:"error4xx", label:"4xx Error",  color:"#fbbf24", bg:"#451a03", test: e => (e.response?.status||0) >= 400 && (e.response?.status||0) < 500 },
  { key:"slow",     label:"Slow >2s",   color:"#fb923c", bg:"#431407", test: e => e.time > 2000 },
  { key:"redirect", label:"Redirect",   color:"#a78bfa", bg:"#2e1065", test: e => (e.response?.status||0) >= 300 && (e.response?.status||0) < 400 },
  { key:"large",    label:"Large >1MB", color:"#38bdf8", bg:"#082f49", test: e => (e.response?.bodySize||0) > 1048576 },
  { key:"noCache",  label:"No Cache",   color:"#94a3b8", bg:"#1e293b", test: e => {
    const cc = (e.response?.headers||[]).find(h=>h.name.toLowerCase()==="cache-control")?.value||"";
    return cc.includes("no-store")||cc.includes("no-cache");
  }},
  { key:"kwMatch",  label:"Keyword Hit", color:"#f0abfc", bg:"#3b0764", test: () => false },
];

const FILTERS = ["All","Errors","Slow","Redirects","Large","XHR/Fetch","Images","Scripts","CSS"];

const SEARCH_SCOPES = [
  { key:"url",         label:"URL" },
  { key:"reqHeaders",  label:"Req Headers" },
  { key:"reqBody",     label:"Req Body" },
  { key:"resHeaders",  label:"Res Headers" },
  { key:"resBody",     label:"Res Body" },
  { key:"cookies",     label:"Cookies" },
];

function getCategory(entry) {
  const mime = entry.response?.content?.mimeType || "";
  if (mime.includes("image")) return "Images";
  if (mime.includes("javascript")||mime.includes("ecmascript")) return "Scripts";
  if (mime.includes("css")) return "CSS";
  if (mime.includes("json")||mime.includes("xml")||entry.request?.method !== "GET") return "XHR/Fetch";
  return "Other";
}

function tryParseJSON(text) {
  try { return { ok:true, data:JSON.parse(text) }; }
  catch { return { ok:false }; }
}

function detectPayloadType(entry) {
  const ct = (entry.request?.headers||[]).find(h=>h.name.toLowerCase()==="content-type")?.value||"";
  if (ct.includes("application/json")) return "json";
  if (ct.includes("application/x-www-form-urlencoded")) return "form";
  if (ct.includes("multipart/form-data")) return "multipart";
  if (ct.includes("application/graphql")||entry.request?.postData?.text?.includes('"query"')) return "graphql";
  return "raw";
}

// Search an entry across selected scopes, return { match: bool, hits: [{scope, snippet}] }
function searchEntry(entry, terms, scopes, useRegex, caseSensitive) {
  if (!terms.length) return { match:false, hits:[] };

  const flags = caseSensitive ? "g" : "gi";
  const matchers = terms.map(t => {
    try { return useRegex ? new RegExp(t, flags) : new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"), flags); }
    catch { return null; }
  }).filter(Boolean);
  if (!matchers.length) return { match:false, hits:[] };

  const candidates = [];
  if (scopes.url) candidates.push({ scope:"URL", text: entry.request?.url||"" });
  if (scopes.reqHeaders) {
    (entry.request?.headers||[]).forEach(h => candidates.push({ scope:`Req Header: ${h.name}`, text: h.value }));
  }
  if (scopes.reqBody) {
    candidates.push({ scope:"Req Body", text: entry.request?.postData?.text||"" });
    (entry.request?.postData?.params||[]).forEach(p => candidates.push({ scope:`Req Param: ${p.name}`, text: p.value||"" }));
    (entry.request?.queryString||[]).forEach(q => candidates.push({ scope:`Query: ${q.name}`, text: q.value||"" }));
  }
  if (scopes.resHeaders) {
    (entry.response?.headers||[]).forEach(h => candidates.push({ scope:`Res Header: ${h.name}`, text: h.value }));
  }
  if (scopes.resBody) candidates.push({ scope:"Res Body", text: entry.response?.content?.text||"" });
  if (scopes.cookies) {
    [...(entry.request?.cookies||[]),...(entry.response?.cookies||[])].forEach(c =>
      candidates.push({ scope:`Cookie: ${c.name}`, text: c.value||"" })
    );
  }

  const hits = [];
  for (const { scope, text } of candidates) {
    if (!text) continue;
    for (const rx of matchers) {
      rx.lastIndex = 0;
      const m = rx.exec(text);
      if (m) {
        const start = Math.max(0, m.index - 40);
        const end   = Math.min(text.length, m.index + m[0].length + 60);
        const snippet = (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
        hits.push({ scope, snippet, term: m[0] });
        break;
      }
    }
  }
  return { match: hits.length > 0, hits };
}

// ─── Highlight text ───────────────────────────────────────────────────────────

function Highlight({ text, terms, caseSensitive }) {
  if (!terms.length || !text) return <span>{text}</span>;
  const flags = caseSensitive ? "g" : "gi";
  const pattern = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join("|");
  let rx;
  try { rx = new RegExp(`(${pattern})`, flags); } catch { return <span>{text}</span>; }
  const parts = text.split(rx);
  return (
    <span>
      {parts.map((p,i) => rx.test(p)
        ? <mark key={i} style={{ background:"#854d0e", color:"#fde68a", borderRadius:2, padding:"0 1px" }}>{p}</mark>
        : <span key={i}>{p}</span>
      )}
    </span>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function Pre({ text }) {
  return (
    <pre style={{ color:"#94a3b8", fontSize:11, whiteSpace:"pre-wrap", wordBreak:"break-all",
      background:"#070d1a", padding:12, borderRadius:6, margin:0, maxHeight:280, overflowY:"auto" }}>
      {text?.substring(0,4000)}
    </pre>
  );
}

function Section({ title, children }) {
  return (
    <div style={{ marginBottom:12 }}>
      <div style={{ color:"#4b5563", textTransform:"uppercase", fontSize:10, letterSpacing:"0.1em", marginBottom:6 }}>{title}</div>
      {children}
    </div>
  );
}

function KV({ k, v }) {
  return (
    <div style={{ display:"flex", gap:8, padding:"4px 0", borderBottom:"1px solid #0f172a", alignItems:"flex-start", fontSize:11 }}>
      <span style={{ color:"#60a5fa", minWidth:140, flexShrink:0, wordBreak:"break-all" }}>{k}</span>
      <span style={{ color:"#94a3b8", wordBreak:"break-all" }}>{v}</span>
    </div>
  );
}

function Empty({ text }) {
  return <div style={{ color:"#4b5563", textAlign:"center", padding:32, fontSize:12 }}>{text}</div>;
}

function StatCard({ label, value, color, sub }) {
  return (
    <div style={{ background:"#0b1120", border:"1px solid #1e293b", borderRadius:10, padding:"12px 16px", flex:1, minWidth:90 }}>
      <div style={{ color:color||"#60a5fa", fontSize:20, fontWeight:800, fontFamily:"'JetBrains Mono',monospace", lineHeight:1 }}>{value}</div>
      <div style={{ color:"#6b7280", fontSize:10, marginTop:4 }}>{label}</div>
      {sub && <div style={{ color:"#4b5563", fontSize:10, marginTop:1 }}>{sub}</div>}
    </div>
  );
}

function JsonTree({ data, depth=0 }) {
  const [collapsed, setCollapsed] = useState({});
  if (data === null) return <span style={{ color:"#f87171" }}>null</span>;
  if (typeof data !== "object") {
    const color = typeof data==="string" ? "#34d399" : typeof data==="boolean" ? "#a78bfa" : "#fbbf24";
    return <span style={{ color }}>{JSON.stringify(data)}</span>;
  }
  const isArr = Array.isArray(data);
  const keys  = Object.keys(data);
  return (
    <div style={{ fontFamily:"'JetBrains Mono',monospace", fontSize:11, lineHeight:1.7 }}>
      {keys.map(k => {
        const v = data[k];
        const isObj = v !== null && typeof v === "object";
        return (
          <div key={k} style={{ paddingLeft:depth*14 }}>
            <span onClick={() => isObj && setCollapsed(c=>({...c,[k]:!c[k]}))}
              style={{ cursor:isObj?"pointer":"default", color:"#60a5fa" }}>
              {isArr ? `[${k}]` : k}
            </span>
            <span style={{ color:"#4b5563" }}>: </span>
            {isObj
              ? collapsed[k]
                ? <span style={{ color:"#4b5563" }}>{Array.isArray(v)?`[…${v.length}]`:`{…${Object.keys(v).length}}`}</span>
                : <JsonTree data={v} depth={depth+1} />
              : <JsonTree data={v} depth={depth+1} />
            }
          </div>
        );
      })}
    </div>
  );
}

// ─── Payload Tab ──────────────────────────────────────────────────────────────

function PayloadTab({ entry }) {
  const qs    = entry.request?.queryString || [];
  const pd    = entry.request?.postData;
  const ptype = pd ? detectPayloadType(entry) : null;

  return (
    <div style={{ display:"flex", flexDirection:"column", gap:14 }}>
      {qs.length > 0 && (
        <Section title="Query String">
          <div style={{ background:"#070d1a", borderRadius:6, overflow:"hidden" }}>
            {qs.map((q,i) => (
              <div key={i} style={{ display:"flex", gap:8, padding:"5px 10px", borderBottom:"1px solid #0f172a", fontSize:11 }}>
                <span style={{ color:"#60a5fa", minWidth:140, flexShrink:0, wordBreak:"break-all" }}>{q.name}</span>
                <span style={{ color:"#94a3b8", wordBreak:"break-all" }}>{decodeURIComponent(q.value||"")}</span>
              </div>
            ))}
          </div>
        </Section>
      )}
      {pd && (
        <Section title={`Request Body · ${ptype?.toUpperCase()}`}>
          {ptype === "json" && (() => {
            const p = tryParseJSON(pd.text);
            return p.ok ? <div style={{ background:"#070d1a", borderRadius:6, padding:10 }}><JsonTree data={p.data} /></div> : <Pre text={pd.text} />;
          })()}
          {ptype === "graphql" && (() => {
            const p = tryParseJSON(pd.text);
            if (p.ok) return (
              <div style={{ display:"flex", flexDirection:"column", gap:8 }}>
                {p.data.query && <><div style={{ color:"#4b5563", fontSize:10, letterSpacing:"0.1em", textTransform:"uppercase" }}>Query</div><Pre text={p.data.query} /></>}
                {p.data.variables && <><div style={{ color:"#4b5563", fontSize:10, letterSpacing:"0.1em", textTransform:"uppercase" }}>Variables</div><div style={{ background:"#070d1a", borderRadius:6, padding:10 }}><JsonTree data={p.data.variables} /></div></>}
                {p.data.operationName && <KV k="Operation" v={p.data.operationName} />}
              </div>
            );
            return <Pre text={pd.text} />;
          })()}
          {ptype === "form" && (pd.params?.length > 0
            ? <div style={{ background:"#070d1a", borderRadius:6, overflow:"hidden" }}>
                {pd.params.map((p,i) => (
                  <div key={i} style={{ display:"flex", gap:8, padding:"5px 10px", borderBottom:"1px solid #0f172a", fontSize:11 }}>
                    <span style={{ color:"#34d399", minWidth:140, flexShrink:0 }}>{p.name}</span>
                    <span style={{ color:"#94a3b8", wordBreak:"break-all" }}>{decodeURIComponent(p.value||"")}</span>
                  </div>
                ))}
              </div>
            : <Pre text={pd.text} />
          )}
          {(ptype==="raw"||ptype==="multipart") && <Pre text={pd.text} />}
        </Section>
      )}
      {!qs.length && !pd && <Empty text="No payload data for this request" />}
    </div>
  );
}

// ─── Detail Panel ─────────────────────────────────────────────────────────────

function DetailPanel({ entry, onClose, kwHits, searchTerms, caseSensitive }) {
  const [tab, setTab] = useState("headers");
  if (!entry) return null;

  const reqHeaders = entry.request?.headers || [];
  const resHeaders = entry.response?.headers || [];
  const timing     = entry.timings || {};
  const content    = entry.response?.content;
  const cookies    = [...(entry.request?.cookies||[]),...(entry.response?.cookies||[])];
  const tabs = ["headers","payload","response","timing","cookies"];

  return (
    <div style={{
      position:"fixed", right:0, top:0, bottom:0, width:500,
      background:"#070d1a", borderLeft:"1px solid #1e3a5f",
      display:"flex", flexDirection:"column", zIndex:100,
      fontFamily:"'JetBrains Mono',monospace", fontSize:12,
      boxShadow:"-8px 0 32px #00000066",
    }}>
      <div style={{ padding:"12px 16px", borderBottom:"1px solid #1e3a5f", display:"flex", justifyContent:"space-between", alignItems:"flex-start" }}>
        <div style={{ flex:1, overflow:"hidden" }}>
          <div style={{ display:"flex", gap:8, alignItems:"center", marginBottom:4 }}>
            <span style={{ color:METHOD_COLOR[entry.request?.method]||"#94a3b8", fontWeight:700 }}>{entry.request?.method}</span>
            <span style={{ background:STATUS_BG(entry.response?.status), color:STATUS_COLOR(entry.response?.status), borderRadius:4, padding:"2px 6px", fontWeight:700, fontSize:11 }}>{entry.response?.status}</span>
            <span style={{ color:"#6b7280", fontSize:11 }}>{fmt(entry.time)}</span>
            <span style={{ color:"#6b7280", fontSize:11 }}>{fmtBytes(entry.response?.bodySize)}</span>
          </div>
          <div style={{ color:"#94a3b8", wordBreak:"break-all", fontSize:11, lineHeight:1.5 }}>
            <Highlight text={entry.request?.url||""} terms={searchTerms} caseSensitive={caseSensitive} />
          </div>
        </div>
        <button onClick={onClose} style={{ background:"none", border:"none", color:"#6b7280", fontSize:18, cursor:"pointer", marginLeft:12, padding:0 }}>✕</button>
      </div>

      {/* Keyword hits summary */}
      {kwHits?.length > 0 && (
        <div style={{ background:"#1c0a33", borderBottom:"1px solid #6b21a8", padding:"8px 14px", display:"flex", flexDirection:"column", gap:5 }}>
          <div style={{ color:"#c084fc", fontWeight:700, fontSize:10, letterSpacing:"0.1em", textTransform:"uppercase", marginBottom:2 }}>⌕ Keyword Matches</div>
          {kwHits.map((h,i) => (
            <div key={i} style={{ fontSize:11, lineHeight:1.5 }}>
              <span style={{ color:"#7c3aed", marginRight:6 }}>{h.scope}</span>
              <span style={{ color:"#94a3b8", fontFamily:"monospace" }}>
                <Highlight text={h.snippet} terms={searchTerms} caseSensitive={caseSensitive} />
              </span>
            </div>
          ))}
        </div>
      )}

      <div style={{ display:"flex", borderBottom:"1px solid #1e3a5f" }}>
        {tabs.map(t => (
          <button key={t} onClick={() => setTab(t)} style={{
            background:tab===t?"#0f172a":"none", border:"none",
            borderBottom:tab===t?"2px solid #60a5fa":"2px solid transparent",
            color:tab===t?"#e2e8f0":"#6b7280",
            padding:"8px 12px", cursor:"pointer", fontSize:10,
            fontFamily:"inherit", fontWeight:tab===t?700:400,
            letterSpacing:"0.05em", textTransform:"uppercase",
          }}>{t}</button>
        ))}
      </div>

      <div style={{ flex:1, overflowY:"auto", padding:14 }}>
        {tab === "headers" && (
          <div>
            <Section title="Request Headers">
              {reqHeaders.map((h,i) => (
                <div key={i} style={{ display:"flex", gap:8, padding:"4px 0", borderBottom:"1px solid #0f172a", alignItems:"flex-start", fontSize:11 }}>
                  <span style={{ color:"#60a5fa", minWidth:140, flexShrink:0 }}>{h.name}</span>
                  <span style={{ color:"#94a3b8", wordBreak:"break-all" }}>
                    <Highlight text={h.value} terms={searchTerms} caseSensitive={caseSensitive} />
                  </span>
                </div>
              ))}
            </Section>
            <Section title="Response Headers">
              {resHeaders.map((h,i) => (
                <div key={i} style={{ display:"flex", gap:8, padding:"4px 0", borderBottom:"1px solid #0f172a", alignItems:"flex-start", fontSize:11 }}>
                  <span style={{ color:"#60a5fa", minWidth:140, flexShrink:0 }}>{h.name}</span>
                  <span style={{ color:"#94a3b8", wordBreak:"break-all" }}>
                    <Highlight text={h.value} terms={searchTerms} caseSensitive={caseSensitive} />
                  </span>
                </div>
              ))}
            </Section>
          </div>
        )}
        {tab === "payload"  && <PayloadTab entry={entry} />}
        {tab === "response" && (
          <div>
            <KV k="MIME Type" v={content?.mimeType||"—"} />
            <KV k="Body Size" v={fmtBytes(entry.response?.bodySize)} />
            {content?.text && (
              <div style={{ marginTop:10 }}>
                <div style={{ color:"#4b5563", fontSize:10, letterSpacing:"0.1em", textTransform:"uppercase", marginBottom:4 }}>Body</div>
                {(() => {
                  const p = tryParseJSON(content.text);
                  return p.ok
                    ? <div style={{ background:"#070d1a", borderRadius:6, padding:10 }}><JsonTree data={p.data} /></div>
                    : <Pre text={content.text} />;
                })()}
              </div>
            )}
          </div>
        )}
        {tab === "timing" && (
          <div>
            {Object.entries(timing).filter(([,v])=>v>0).map(([k,v]) => (
              <div key={k} style={{ marginBottom:10 }}>
                <div style={{ display:"flex", justifyContent:"space-between", marginBottom:4 }}>
                  <span style={{ color:"#94a3b8", textTransform:"capitalize" }}>{k}</span>
                  <span style={{ color:"#e2e8f0", fontWeight:700 }}>{fmt(v)}</span>
                </div>
                <div style={{ background:"#1e293b", borderRadius:3, height:6 }}>
                  <div style={{ background:"#3b82f6", height:"100%", width:`${Math.min(100,(v/entry.time)*100)}%`, borderRadius:3 }} />
                </div>
              </div>
            ))}
            <div style={{ marginTop:14, paddingTop:14, borderTop:"1px solid #1e3a5f", display:"flex", justifyContent:"space-between" }}>
              <span style={{ color:"#94a3b8" }}>Total</span>
              <span style={{ color:"#60a5fa", fontWeight:700, fontSize:14 }}>{fmt(entry.time)}</span>
            </div>
          </div>
        )}
        {tab === "cookies" && (
          cookies.length===0 ? <Empty text="No cookies" />
          : cookies.map((c,i) => <KV key={i} k={c.name} v={c.value} />)
        )}
      </div>
    </div>
  );
}

// ─── Keyword Search Panel ─────────────────────────────────────────────────────

function SearchPanel({ entries, onResults, onClose }) {
  const [raw,         setRaw]         = useState("");
  const [useRegex,    setUseRegex]    = useState(false);
  const [caseSens,    setCaseSens]    = useState(false);
  const [scopes,      setScopes]      = useState({ url:true, reqHeaders:true, reqBody:true, resHeaders:true, resBody:true, cookies:false });
  const [results,     setResults]     = useState(null); // null = not run yet
  const [running,     setRunning]     = useState(false);
  const inputRef = useRef(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  const terms = raw.trim() ? raw.split(/\s+AND\s+/i).map(t=>t.trim()).filter(Boolean) : [];

  const run = useCallback(() => {
    if (!terms.length) return;
    setRunning(true);
    // run async so UI doesn't freeze on large HARs
    setTimeout(() => {
      const out = [];
      for (const entry of entries) {
        const { match, hits } = searchEntry(entry, terms, scopes, useRegex, caseSens);
        if (match) out.push({ entry, hits });
      }
      setResults(out);
      onResults(out.map(r => r.entry._idx), terms, caseSens);
      setRunning(false);
    }, 10);
  }, [terms, scopes, useRegex, caseSens, entries, onResults]);

  const clear = () => {
    setRaw(""); setResults(null);
    onResults([], [], false);
  };

  const toggleScope = (k) => setScopes(s => ({ ...s, [k]: !s[k] }));

  return (
    <div style={{
      position:"fixed", left:0, top:0, bottom:0, width:380,
      background:"#070d1a", borderRight:"1px solid #1e3a5f",
      display:"flex", flexDirection:"column", zIndex:100,
      fontFamily:"'JetBrains Mono',monospace", fontSize:12,
      boxShadow:"8px 0 32px #00000066",
    }}>
      {/* Header */}
      <div style={{ padding:"12px 14px", borderBottom:"1px solid #1e3a5f", display:"flex", justifyContent:"space-between", alignItems:"center" }}>
        <div>
          <div style={{ fontWeight:700, color:"#e2e8f0", fontSize:13 }}>⌕ Deep Search</div>
          <div style={{ color:"#4b5563", fontSize:10, marginTop:1 }}>100% local · no data leaves your browser</div>
        </div>
        <button onClick={onClose} style={{ background:"none", border:"none", color:"#6b7280", fontSize:18, cursor:"pointer" }}>✕</button>
      </div>

      <div style={{ flex:1, overflowY:"auto", padding:14, display:"flex", flexDirection:"column", gap:14 }}>

        {/* Search input */}
        <div>
          <div style={{ color:"#4b5563", fontSize:10, textTransform:"uppercase", letterSpacing:"0.1em", marginBottom:6 }}>
            Search Terms <span style={{ color:"#374151" }}>(separate multiple with AND)</span>
          </div>
          <textarea
            ref={inputRef}
            value={raw}
            onChange={e => setRaw(e.target.value)}
            onKeyDown={e => { if (e.key==="Enter" && (e.metaKey||e.ctrlKey)) run(); }}
            placeholder={"token_expired\nor: 401 AND login\nor: /api/auth AND Bearer"}
            rows={3}
            style={{
              width:"100%", background:"#0b1120", border:"1px solid #1e293b",
              borderRadius:7, padding:"9px 11px", color:"#e2e8f0",
              fontSize:12, fontFamily:"inherit", outline:"none", resize:"vertical",
              lineHeight:1.6,
            }}
          />
        </div>

        {/* Options */}
        <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>
          {[
            { label:"Regex", val:useRegex, set:setUseRegex },
            { label:"Case sensitive", val:caseSens, set:setCaseSens },
          ].map(({ label, val, set }) => (
            <button key={label} onClick={() => set(v=>!v)} style={{
              background:val?"#1e3a5f":"#0b1120",
              border:`1px solid ${val?"#3b82f6":"#1e293b"}`,
              borderRadius:5, padding:"4px 10px", cursor:"pointer",
              color:val?"#60a5fa":"#6b7280",
              fontSize:11, fontFamily:"inherit",
            }}>{label}</button>
          ))}
        </div>

        {/* Scope toggles */}
        <div>
          <div style={{ color:"#4b5563", fontSize:10, textTransform:"uppercase", letterSpacing:"0.1em", marginBottom:6 }}>Search In</div>
          <div style={{ display:"flex", flexWrap:"wrap", gap:6 }}>
            {SEARCH_SCOPES.map(s => (
              <button key={s.key} onClick={() => toggleScope(s.key)} style={{
                background:scopes[s.key]?"#1e3a5f":"#0b1120",
                border:`1px solid ${scopes[s.key]?"#3b82f6":"#1e293b"}`,
                borderRadius:5, padding:"4px 10px", cursor:"pointer",
                color:scopes[s.key]?"#60a5fa":"#6b7280",
                fontSize:11, fontFamily:"inherit",
              }}>{s.label}</button>
            ))}
          </div>
        </div>

        {/* Run button */}
        <div style={{ display:"flex", gap:8 }}>
          <button onClick={run} disabled={!terms.length||running} style={{
            flex:1, background:terms.length&&!running?"#1e3a5f":"#0b1120",
            border:`1px solid ${terms.length&&!running?"#3b82f6":"#1e293b"}`,
            borderRadius:7, padding:"9px", cursor:terms.length&&!running?"pointer":"not-allowed",
            color:terms.length&&!running?"#60a5fa":"#374151",
            fontSize:12, fontFamily:"inherit", fontWeight:700, letterSpacing:"0.05em",
          }}>
            {running ? "Searching…" : "⌕ Run Search  ⌘↵"}
          </button>
          {results !== null && (
            <button onClick={clear} style={{
              background:"#0b1120", border:"1px solid #1e293b",
              borderRadius:7, padding:"9px 14px", cursor:"pointer",
              color:"#6b7280", fontSize:12, fontFamily:"inherit",
            }}>Clear</button>
          )}
        </div>

        {/* Results */}
        {results !== null && (
          <div>
            <div style={{ color:"#4b5563", fontSize:10, textTransform:"uppercase", letterSpacing:"0.1em", marginBottom:8 }}>
              {results.length} match{results.length!==1?"es":""} found
              {results.length > 0 && <span style={{ color:"#374151" }}> · rows highlighted in list</span>}
            </div>
            {results.length === 0 && <Empty text="No matches in HAR data" />}
            {results.map(({ entry, hits }) => (
              <div key={entry._idx} style={{
                background:"#0b1120", border:"1px solid #1e293b",
                borderLeft:"3px solid #7c3aed",
                borderRadius:6, padding:"9px 11px", marginBottom:8,
              }}>
                <div style={{ display:"flex", gap:6, alignItems:"center", marginBottom:5 }}>
                  <span style={{ color:"#6b7280", fontSize:10 }}>#{entry._idx+1}</span>
                  <span style={{ color:METHOD_COLOR[entry.request?.method]||"#94a3b8", fontWeight:700, fontSize:10 }}>{entry.request?.method}</span>
                  <span style={{ background:STATUS_BG(entry.response?.status), color:STATUS_COLOR(entry.response?.status), borderRadius:3, padding:"1px 5px", fontWeight:700, fontSize:10 }}>{entry.response?.status}</span>
                  <span style={{ color:"#6b7280", fontSize:10 }}>{fmt(entry.time)}</span>
                </div>
                <div style={{ color:"#94a3b8", fontSize:10, wordBreak:"break-all", marginBottom:6 }}>
                  <Highlight text={(entry.request?.url||"").replace(/^https?:\/\/[^/]+/,"")} terms={terms} caseSensitive={caseSens} />
                </div>
                {hits.map((h,i) => (
                  <div key={i} style={{ marginBottom:4 }}>
                    <span style={{ color:"#7c3aed", fontSize:10, marginRight:6 }}>{h.scope}</span>
                    <span style={{ color:"#6b7280", fontFamily:"monospace", fontSize:10 }}>
                      <Highlight text={h.snippet} terms={terms} caseSensitive={caseSens} />
                    </span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Entry Row ────────────────────────────────────────────────────────────────

function EntryRow({ entry, onClick, selected, kwMatchIds }) {
  const idx    = entry._idx;
  const status = entry.response?.status;
  const url    = entry.request?.url || "";
  const shortUrl = url.replace(/^https?:\/\/[^/]+/,"").substring(0,65) || url;
  const host = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
  const flags = FLAG_RULES.filter(r => r.key !== "kwMatch" && r.test(entry)).map(r=>r.key);
  const isKw  = kwMatchIds.has(idx);
  if (isKw) flags.push("kwMatch");

  return (
    <div onClick={() => onClick(idx)} style={{
      display:"grid",
      gridTemplateColumns:"48px 64px 72px 1fr 76px 84px 110px",
      alignItems:"center", gap:"0 8px",
      padding:"7px 16px", cursor:"pointer",
      borderBottom:"1px solid #1a2540",
      background: selected ? "#0f172a" : isKw ? "#1a0a2e" : idx%2===0 ? "#0b1120" : "#0d1527",
      borderLeft: selected ? "3px solid #60a5fa" : isKw ? "3px solid #7c3aed" : "3px solid transparent",
      transition:"background 0.1s", fontSize:12,
      fontFamily:"'JetBrains Mono',monospace",
    }}>
      <span style={{ color:"#6b7280", textAlign:"right", paddingRight:8, fontSize:11 }}>{idx+1}</span>
      <span style={{ background:STATUS_BG(status), color:STATUS_COLOR(status), borderRadius:4, padding:"2px 6px", fontWeight:700, textAlign:"center", fontSize:11 }}>{status||"—"}</span>
      <span style={{ color:METHOD_COLOR[entry.request?.method]||"#94a3b8", fontWeight:700, fontSize:11 }}>{entry.request?.method}</span>
      <div style={{ overflow:"hidden" }}>
        <div style={{ color:"#e2e8f0", whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{shortUrl}</div>
        <div style={{ color:"#374151", fontSize:10, marginTop:1 }}>{host}</div>
      </div>
      <span style={{ color:"#94a3b8", textAlign:"right" }}>{fmtBytes(entry.response?.bodySize)}</span>
      <span style={{ color:entry.time>2000?"#f87171":entry.time>1000?"#fbbf24":"#94a3b8", textAlign:"right", fontWeight:entry.time>2000?700:400 }}>{fmt(entry.time)}</span>
      <div style={{ display:"flex", gap:3, flexWrap:"wrap" }}>
        {flags.map(f => {
          const rule = FLAG_RULES.find(r=>r.key===f);
          return rule ? <span key={f} style={{ background:rule.bg, color:rule.color, borderRadius:3, padding:"1px 4px", fontSize:9, fontWeight:700, whiteSpace:"nowrap" }}>{rule.label}</span> : null;
        })}
      </div>
    </div>
  );
}

// ─── Main App ─────────────────────────────────────────────────────────────────

export default function HARAnalyzer() {
  const [entries,    setEntries]    = useState([]);
  const [harInfo,    setHarInfo]    = useState(null);
  const [filter,     setFilter]     = useState("All");
  const [search,     setSearch]     = useState("");
  const [selected,   setSelected]   = useState(null);
  const [dragging,   setDragging]   = useState(false);
  const [sortBy,     setSortBy]     = useState("index");
  const [sortDir,    setSortDir]    = useState(1);
  const [flagFilter, setFlagFilter] = useState(null);
  const [showSearch, setShowSearch] = useState(false);
  const [kwMatchIds, setKwMatchIds] = useState(new Set());
  const [kwTerms,    setKwTerms]    = useState([]);
  const [kwCase,     setKwCase]     = useState(false);
  const [kwHitsMap,  setKwHitsMap]  = useState({});

  const loadHAR = useCallback((text) => {
    try {
      const har = JSON.parse(text);
      const e   = har.log?.entries || [];
      setEntries(e.map((en,i) => ({ ...en, _idx:i })));
      setHarInfo({ creator:har.log?.creator });
      setSelected(null); setFilter("All"); setSearch(""); setFlagFilter(null);
      setKwMatchIds(new Set()); setKwTerms([]); setKwHitsMap({});
    } catch { alert("Invalid HAR file."); }
  }, []);

  const onDrop = useCallback((e) => {
    e.preventDefault(); setDragging(false);
    const file = e.dataTransfer.files[0]; if (!file) return;
    const r = new FileReader(); r.onload = ev => loadHAR(ev.target.result); r.readAsText(file);
  }, [loadHAR]);

  const onFile = useCallback((e) => {
    const file = e.target.files[0]; if (!file) return;
    const r = new FileReader(); r.onload = ev => loadHAR(ev.target.result); r.readAsText(file);
  }, [loadHAR]);

  const flagCounts = useMemo(() => {
    const counts = {};
    FLAG_RULES.forEach(r => {
      counts[r.key] = r.key==="kwMatch" ? kwMatchIds.size : entries.filter(r.test).length;
    });
    return counts;
  }, [entries, kwMatchIds]);

  const stats = useMemo(() => {
    if (!entries.length) return null;
    const errors    = entries.filter(e => (e.response?.status||0) >= 400).length;
    const slow      = entries.filter(e => e.time > 2000).length;
    const totalSize = entries.reduce((a,e) => a + Math.max(0,e.response?.bodySize||0), 0);
    const times     = entries.map(e=>e.time).filter(Boolean);
    const avgTime   = times.length ? times.reduce((a,b)=>a+b,0)/times.length : 0;
    const maxTime   = Math.max(...times);
    return { total:entries.length, errors, slow, totalSize, avgTime, maxTime };
  }, [entries]);

  const filtered = useMemo(() => {
    let res = [...entries];
    if (filter !== "All") {
      if (filter==="Errors")    res = res.filter(e=>(e.response?.status||0)>=400);
      else if (filter==="Slow") res = res.filter(e=>e.time>2000);
      else if (filter==="Redirects") res = res.filter(e=>(e.response?.status||0)>=300&&(e.response?.status||0)<400);
      else if (filter==="Large") res = res.filter(e=>(e.response?.bodySize||0)>1048576);
      else res = res.filter(e=>getCategory(e)===filter);
    }
    if (flagFilter==="kwMatch") res = res.filter(e=>kwMatchIds.has(e._idx));
    else if (flagFilter) {
      const rule = FLAG_RULES.find(r=>r.key===flagFilter);
      if (rule) res = res.filter(e=>rule.test(e));
    }
    if (search) {
      const s = search.toLowerCase();
      res = res.filter(e =>
        (e.request?.url||"").toLowerCase().includes(s) ||
        String(e.response?.status).includes(s) ||
        (e.request?.method||"").toLowerCase().includes(s)
      );
    }
    if (sortBy !== "index") {
      res = [...res].sort((a,b) => {
        let av,bv;
        if (sortBy==="status") { av=a.response?.status||0; bv=b.response?.status||0; }
        if (sortBy==="time")   { av=a.time; bv=b.time; }
        if (sortBy==="size")   { av=a.response?.bodySize||0; bv=b.response?.bodySize||0; }
        return (av-bv)*sortDir;
      });
    }
    return res;
  }, [entries, filter, search, flagFilter, sortBy, sortDir, kwMatchIds]);

  const toggleSort = (col) => {
    if (sortBy===col) setSortDir(d=>-d); else { setSortBy(col); setSortDir(-1); }
  };

  const SortBtn = ({ col, label }) => (
    <span onClick={() => toggleSort(col)} style={{ cursor:"pointer", color:sortBy===col?"#60a5fa":"#4b5563", userSelect:"none" }}>
      {label}{sortBy===col?(sortDir===1?" ↑":" ↓"):""}
    </span>
  );

  const handleSearchResults = useCallback((ids, terms, cs) => {
    setKwMatchIds(new Set(ids));
    setKwTerms(terms);
    setKwCase(cs);
    // build hits map for detail panel
    if (ids.length && terms.length) {
      // we'll re-run search on demand in detail panel via kwHitsMap
    } else {
      setKwHitsMap({});
    }
  }, []);

  // Compute hits for selected entry on the fly
  const selectedHits = useMemo(() => {
    if (selected === null || !kwTerms.length) return [];
    const entry = entries[selected];
    if (!entry) return [];
    const allScopes = { url:true, reqHeaders:true, reqBody:true, resHeaders:true, resBody:true, cookies:true };
    const { hits } = searchEntry(entry, kwTerms, allScopes, false, kwCase);
    return hits;
  }, [selected, entries, kwTerms, kwCase]);

  const leftPad  = showSearch ? 380 : 0;
  const rightPad = selected !== null ? 500 : 0;

  return (
    <div style={{ minHeight:"100vh", background:"#060c18", color:"#e2e8f0", fontFamily:"'JetBrains Mono',monospace", display:"flex", flexDirection:"column" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700;800&family=Syne:wght@700;800&display=swap');
        ::-webkit-scrollbar { width:6px; height:6px; }
        ::-webkit-scrollbar-track { background:#070d1a; }
        ::-webkit-scrollbar-thumb { background:#1e3a5f; border-radius:3px; }
        * { box-sizing:border-box; }
      `}</style>

      {/* Header */}
      <div style={{ padding:"13px 20px", borderBottom:"1px solid #1e293b", display:"flex", alignItems:"center", gap:12, background:"#070d1a" }}>
        <div>
          <div style={{ fontFamily:"'Syne',sans-serif", fontWeight:800, fontSize:20, letterSpacing:"-0.02em", color:"#e2e8f0" }}>
            HAR<span style={{ color:"#3b82f6" }}>.</span>ANALYZER
          </div>
          <div style={{ color:"#4b5563", fontSize:10, letterSpacing:"0.1em", textTransform:"uppercase" }}>Network Inspector</div>
        </div>
        {harInfo && <div style={{ color:"#374151", fontSize:11, marginLeft:8 }}>{harInfo.creator?.name} · {entries.length} requests</div>}
        <div style={{ flex:1 }} />
        {entries.length > 0 && (
          <button onClick={() => setShowSearch(v=>!v)} style={{
            background:showSearch?"#1c0a33":"#0f172a",
            border:`1px solid ${showSearch?"#7c3aed":"#1e293b"}`,
            borderRadius:6, padding:"7px 14px", cursor:"pointer",
            color:showSearch?"#c084fc":"#6b7280",
            fontSize:11, fontFamily:"inherit", fontWeight:700,
          }}>⌕ Deep Search {showSearch?"▾":"▸"}</button>
        )}
        <label style={{ background:"#1e3a5f", color:"#60a5fa", padding:"7px 14px", borderRadius:6, cursor:"pointer", fontSize:11, fontWeight:700, border:"1px solid #2563eb", letterSpacing:"0.05em" }}>
          LOAD HAR
          <input type="file" accept=".har,.json" onChange={onFile} style={{ display:"none" }} />
        </label>
      </div>

      {entries.length === 0 ? (
        <div onDrop={onDrop} onDragOver={e=>{e.preventDefault();setDragging(true);}} onDragLeave={()=>setDragging(false)}
          style={{ flex:1, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center",
            border:`2px dashed ${dragging?"#3b82f6":"#1e293b"}`, margin:32, borderRadius:16,
            background:dragging?"#0a1628":"transparent", transition:"all 0.2s" }}>
          <div style={{ fontSize:48, marginBottom:16, opacity:0.4 }}>⬇</div>
          <div style={{ fontFamily:"'Syne',sans-serif", fontSize:22, fontWeight:800, color:"#e2e8f0", marginBottom:8 }}>Drop your HAR file here</div>
          <div style={{ color:"#4b5563", fontSize:13 }}>or use the "Load HAR" button above</div>
          <div style={{ color:"#374151", fontSize:11, marginTop:24, textAlign:"center", maxWidth:420 }}>
            Chrome DevTools → Network → right-click → Save all as HAR with content
          </div>
        </div>
      ) : (
        <div style={{ flex:1, display:"flex", flexDirection:"column", overflow:"hidden" }}>
          {stats && (
            <div style={{ display:"flex", gap:10, padding:"10px 16px", flexWrap:"wrap", borderBottom:"1px solid #1e293b", background:"#070d1a" }}>
              <StatCard label="TOTAL" value={stats.total} color="#60a5fa" />
              <StatCard label="ERRORS" value={stats.errors} color={stats.errors>0?"#f87171":"#34d399"} />
              <StatCard label="SLOW >2s" value={stats.slow} color={stats.slow>0?"#fbbf24":"#34d399"} />
              <StatCard label="AVG TIME" value={fmt(stats.avgTime)} color="#a78bfa" sub={`max ${fmt(stats.maxTime)}`} />
              <StatCard label="TRANSFERRED" value={fmtBytes(stats.totalSize)} color="#38bdf8" />
              {kwMatchIds.size > 0 && <StatCard label="KW MATCHES" value={kwMatchIds.size} color="#c084fc" />}
            </div>
          )}

          {/* Flag badges */}
          <div style={{ display:"flex", gap:8, padding:"8px 16px", flexWrap:"wrap", borderBottom:"1px solid #1e293b", background:"#080f1e" }}>
            {FLAG_RULES.map(r => flagCounts[r.key] > 0 && (
              <span key={r.key} onClick={() => setFlagFilter(flagFilter===r.key?null:r.key)} style={{
                background:flagFilter===r.key?r.color:r.bg,
                color:flagFilter===r.key?"#070d1a":r.color,
                border:`1px solid ${r.color}44`, borderRadius:5,
                padding:"4px 10px", fontSize:11, fontWeight:700,
                cursor:"pointer", transition:"all 0.15s", letterSpacing:"0.03em",
              }}>
                {r.label} · {flagCounts[r.key]}
              </span>
            ))}
          </div>

          {/* Quick filter bar */}
          <div style={{ display:"flex", gap:8, padding:"8px 16px", borderBottom:"1px solid #1e293b", flexWrap:"wrap", alignItems:"center", background:"#070d1a" }}>
            {FILTERS.map(f => (
              <button key={f} onClick={() => setFilter(f)} style={{
                background:filter===f?"#1e3a5f":"none",
                border:`1px solid ${filter===f?"#3b82f6":"#1e293b"}`,
                borderRadius:5, padding:"4px 12px",
                color:filter===f?"#60a5fa":"#6b7280",
                fontSize:11, cursor:"pointer", fontFamily:"inherit", fontWeight:filter===f?700:400,
              }}>{f}</button>
            ))}
            <input value={search} onChange={e=>setSearch(e.target.value)}
              placeholder="Quick filter: URL, status, method…"
              style={{ flex:1, minWidth:180, background:"#0b1120", border:"1px solid #1e293b",
                borderRadius:5, padding:"5px 12px", color:"#e2e8f0",
                fontSize:12, fontFamily:"inherit", outline:"none" }} />
            <span style={{ color:"#4b5563", fontSize:11 }}>{filtered.length} results</span>
          </div>

          {/* Table header */}
          <div style={{ display:"grid", gridTemplateColumns:"48px 64px 72px 1fr 76px 84px 110px",
            gap:"0 8px", padding:"6px 16px", background:"#050b16",
            borderBottom:"1px solid #1e293b", fontSize:10,
            letterSpacing:"0.08em", textTransform:"uppercase", color:"#4b5563", alignItems:"center" }}>
            <span>#</span>
            <SortBtn col="status" label="STATUS" />
            <span>METHOD</span>
            <span>URL</span>
            <SortBtn col="size" label="SIZE" />
            <SortBtn col="time" label="TIME" />
            <span>FLAGS</span>
          </div>

          {/* Table body */}
          <div style={{ flex:1, overflowY:"auto", paddingLeft:leftPad, paddingRight:rightPad }}>
            {filtered.length === 0
              ? <Empty text="No requests match the current filter." />
              : filtered.map(entry => (
                <EntryRow
                  key={entry._idx}
                  entry={entry}
                  onClick={idx => setSelected(selected===idx?null:idx)}
                  selected={selected===entry._idx}
                  kwMatchIds={kwMatchIds}
                />
              ))
            }
          </div>
        </div>
      )}

      {showSearch && (
        <SearchPanel
          entries={entries}
          onResults={handleSearchResults}
          onClose={() => setShowSearch(false)}
        />
      )}

      {selected !== null && entries[selected] && (
        <DetailPanel
          entry={entries[selected]}
          onClose={() => setSelected(null)}
          kwHits={selectedHits}
          searchTerms={kwTerms}
          caseSensitive={kwCase}
        />
      )}
    </div>
  );
}
