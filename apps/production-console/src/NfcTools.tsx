import { protectionStatus } from "./NfcProtection.js";
import { useCallback, useEffect, useState } from "react";
import { contactVcard, NfcUtilitySchema, NfcVcardSchema } from "@oneinfo/contracts";
import { api, type Credentials } from "./api.js";
import { NfcInspector, type NfcReadResult } from "./NfcInspector.js";

const toolErrors: Record<string, string> = {
  UPDATE_ANDROID_APP_FOR_FORMAT: "Install companion 0.5.1 or newer. No card was changed.",
  UPDATE_ANDROID_APP_FOR_VCARD: "Install Oneinfo companion 0.4.0 or newer on the phone, then retry. No tag was changed.",
  FORMAT_WRITE_KEY_REQUIRED: "Format stopped before writing. A data sector requires its original write key. Use Remove protection with the original credential or use another card.",
  FORMAT_READ_ONLY_SECTORS: "Format stopped before writing. Remove protection with the original credential first.",
  FORMAT_ACCESS_UNKNOWN: "Format stopped before writing. The phone could not verify sector access. Run Check protection.",
  FORMAT_READBACK_MISMATCH: "The phone could not verify empty NDEF. Read the card and check protection before retrying.",
  WRITE_FAILED: "The phone could not confirm the write. Read the card and check protection before retrying. Android’s writable flag alone does not guarantee write access.",
};

interface Session {
  id: string; state: string; createdAt: string; expiresAt: string;
  protection?: { operation: "CHECK" | "PROTECT" | "UNPROTECT" };
  utility?: { operation: string; recordType?: string; value?: string };
  result?: NfcReadResult;
}

export function NfcTools({ credentials, connected, onMessage }: { credentials: Credentials; connected: boolean; onMessage: (message: string) => void }) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [recordType, setRecordType] = useState("URL");
  const [value, setValue] = useState("");
  const [vcardMode, setVcardMode] = useState("FORM");
  const [contact, setContact] = useState({ displayName: "", phone: "", email: "", company: "", headline: "", website: "" });
  const content = recordType === "VCARD" && vcardMode === "FORM"
    ? contact.displayName.trim() ? contactVcard({ ...contact, displayName: contact.displayName.trim() }) : ""
    : value;
  const [confirmed, setConfirmed] = useState(false);
  const [formatConfirmed, setFormatConfirmed] = useState(false);
  const [eraseConfirmed, setEraseConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [syncError, setSyncError] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [showDetails, setShowDetails] = useState(true);
  const pending = sessions.find((session) => ["PENDING", "READING"].includes(session.state));
  const selected = selectedId ? sessions.find((session) => session.id === selectedId) : sessions.find((session) => session.result);

  const refresh = useCallback(async () => {
    const result = await api<{ items: Session[] }>("/api/v1/local-nfc/utility-sessions", {}, credentials);
    setSessions(result.items);
    setSyncError("");
  }, [credentials]);

  useEffect(() => {
    let disposed = false;
    let loading = false;
    const sync = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await api<{ items: Session[] }>("/api/v1/local-nfc/utility-sessions", {}, credentials);
        if (!disposed) { setSessions(result.items); setSyncError(""); }
      } catch (error) { if (!disposed) setSyncError(error instanceof Error ? error.message : "Could not update NFC activity"); }
      finally { loading = false; }
    };
    void sync();
    const interval = window.setInterval(() => void sync(), 1500);
    return () => { disposed = true; window.clearInterval(interval); };
  }, [credentials]);

  const loadVcard = async (file?: File) => {
    if (!file) return;
    setConfirmed(false); setError(""); setValue("");
    if (file.size > 2_048) { setError("Choose a single vCard file up to 2048 bytes. Remove large photos or extra contact fields first."); return; }
    try {
      const parsed = NfcVcardSchema.safeParse(await file.text());
      if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Invalid vCard file"); return; }
      setValue(parsed.data);
    } catch { setError("Could not read this file. Choose it again or paste the vCard below."); }
  };

  const start = async (operation: "READ" | "WRITE" | "ERASE" | "FORMAT") => {
    if (!connected) { setError("Connect your NFC device in the Connection tab first."); return; }
    setError("");
    if (operation === "WRITE" && !confirmed) { setError("Confirm that you want to replace the target tag's existing content."); return; }
    if (operation === "ERASE" && !eraseConfirmed) { setError("Confirm that you want to erase the target tag's NDEF content."); return; }
    if (operation === "WRITE" && recordType === "VCARD") {
      const vcard = NfcVcardSchema.safeParse(content);
      if (!vcard.success) { setError(vcard.error.issues[0]?.message ?? "Check the vCard format"); return; }
    }
    const parsed = NfcUtilitySchema.safeParse(operation === "FORMAT" ? { operation, overwriteConfirmed: formatConfirmed } : operation === "ERASE" ? { operation, overwriteConfirmed: eraseConfirmed } : operation === "WRITE" ? { operation, recordType, value: content, overwriteConfirmed: confirmed } : { operation });
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check NFC content and replacement confirmation"); return; }
    setBusy(true);
    try {
      const session = await api<Session>("/api/v1/local-nfc/utility-sessions", { method: "POST", body: JSON.stringify(parsed.data) }, credentials);
      setSelectedId(session.id); setShowDetails(true); setConfirmed(false); setEraseConfirmed(false); setFormatConfirmed(false);
      await refresh();
      onMessage(operation === "FORMAT" ? "Format queued. Tap only the intended card, then lift and tap again to verify." : operation === "ERASE" ? "Erase queued. Tap ONLY the tag you want to empty against the paired phone." : operation === "WRITE" ? "Write queued. Tap the target tag against the paired phone to replace its content." : "Read queued. Tap a tag against the paired phone.");
    } catch (error) { setError(error instanceof Error ? error.message : "Could not start NFC operation"); }
    finally { setBusy(false); }
  };

  const cancel = async () => {
    if (!pending) return;
    setBusy(true);
    try {
      await api(`/api/v1/local-nfc/utility-sessions/${pending.id}/cancel`, { method: "POST" }, credentials);
      await refresh(); onMessage("Stopped waiting for the tag. Any content already written remains on the tag.");
    } catch (error) { setError(error instanceof Error ? error.message : "Could not stop waiting"); }
    finally { setBusy(false); }
  };

  const exportResult = () => {
    if (!selected?.result) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(selected.result, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = `nfc-${selected.result.uid || selected.id}.json`; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return <section className="nfc-tools">
    <div className="tools-heading"><div><p className="section-label">NFC TOOLBOX</p><h2>A small workspace for every tag.</h2><p>Read and inspect tags, or write a website link, plain text or offline contact using your paired phone.</p></div><span className="pill">GENERAL PURPOSE</span></div>
    {error || syncError ? <p className="tool-error" role="alert">{error || syncError}</p> : null}
    {!connected && <p className="tool-error">No NFC device is online. Open <a href="#connection">Connection</a> to pair your phone or USB-reader bridge.</p>}
    {pending ? <div className="waiting-banner" role="status"><div><strong>{pending.protection ? `${pending.protection.operation === "CHECK" ? "Check" : pending.protection.operation === "PROTECT" ? "Enable" : "Remove"} password protection · tap only the intended tag` : pending.utility?.operation === "FORMAT" ? "Format card · tap once to clear, then lift and tap the same card again to verify" : pending.utility?.operation === "ERASE" ? "Ready to erase · tap ONLY the tag to empty" : pending.utility?.operation === "WRITE" ? "Ready to write · tap the target tag" : "Ready to read · tap a tag"}</strong><small>Keep the Oneinfo companion open. Deadline {new Date(pending.expiresAt).toLocaleTimeString()}.</small></div><button className="secondary" disabled={busy || Boolean(pending.protection && pending.state === "READING")} onClick={() => void cancel()}>Stop waiting</button></div> : null}
    <div className="tool-columns">
      <section className="panel tool-editor"><p className="section-label">01 / INSPECT</p><h2>What's on this tag?</h2><p>Read the UID, NDEF records, capacity, technologies and writable status.</p><button disabled={busy || Boolean(pending)} onClick={() => void start("READ")}>Read NFC tag</button><hr /><p className="section-label">02 / WRITE</p><h2>Put something useful on it.</h2>
        <form onSubmit={(event) => { event.preventDefault(); void start("WRITE"); }}>
          <label>Content type<select value={recordType} onChange={(event) => { setRecordType(event.target.value); setValue(""); setConfirmed(false); setError(""); }}><option value="URL">Website link</option><option value="TEXT">Plain text</option><option value="VCARD">Contact (vCard / .vcf)</option></select></label>
          {recordType === "VCARD" && <>
            <label>Contact entry<select name="vcard-entry" value={vcardMode} onChange={(event) => { setVcardMode(event.target.value); setConfirmed(false); setError(""); }}><option value="FORM">Enter contact details</option><option value="FILE">Load or paste a vCard</option></select></label>
            {vcardMode === "FORM" && <div className="vcard-fields">
              <label>Full name<input name="vcard-name" required maxLength={120} autoComplete="off" value={contact.displayName} onChange={(event) => { setContact({ ...contact, displayName: event.target.value }); setConfirmed(false); }} /></label>
              <label>Phone<input name="vcard-phone" type="tel" maxLength={40} autoComplete="off" value={contact.phone} onChange={(event) => { setContact({ ...contact, phone: event.target.value }); setConfirmed(false); }} /></label>
              <label>Email<input name="vcard-email" type="email" maxLength={254} autoComplete="off" value={contact.email} onChange={(event) => { setContact({ ...contact, email: event.target.value }); setConfirmed(false); }} /></label>
              <label>Company<input name="vcard-company" maxLength={120} autoComplete="off" value={contact.company} onChange={(event) => { setContact({ ...contact, company: event.target.value }); setConfirmed(false); }} /></label>
              <label>Job title<input name="vcard-title" maxLength={160} autoComplete="off" value={contact.headline} onChange={(event) => { setContact({ ...contact, headline: event.target.value }); setConfirmed(false); }} /></label>
              <label>Website<input name="vcard-website" type="url" placeholder="https://example.com" maxLength={300} autoComplete="off" value={contact.website} onChange={(event) => { setContact({ ...contact, website: event.target.value }); setConfirmed(false); }} /></label>
            </div>}
            {vcardMode === "FILE" && <label>Load a vCard file<input type="file" accept=".vcf,.vcard,text/vcard,text/x-vcard" onChange={(event) => { void loadVcard(event.target.files?.[0]); event.target.value = ""; }} /></label>}
            <p>{vcardMode === "FORM" ? "Only the full name is required. The contact is generated automatically from these fields." : "Load one .vcf contact or paste its contents below (vCard 2.1, 3.0 or 4.0, with a full name)."} Up to 2048 bytes. The contact is saved on the tag for offline reading and does not update with the client profile. Contact import support varies by phone. This replaces the online link.</p>
          </>}
          {(recordType !== "VCARD" || vcardMode === "FILE") && <label>{recordType === "URL" ? "HTTP or HTTPS link" : recordType === "VCARD" ? "vCard contact data" : "Text content"}<textarea required rows={recordType === "VCARD" ? 9 : 4} maxLength={2048} value={value} placeholder={recordType === "URL" ? "https://example.com" : recordType === "VCARD" ? "BEGIN:VCARD\nVERSION:3.0\nFN:Full Name\nN:;Full Name;;;\nTEL:+8801712345678\nEMAIL:name@example.com\nEND:VCARD" : "Write a note, product detail or short message…"} onChange={(event) => { setValue(event.target.value); setConfirmed(false); }} /></label>}
          <small>{new TextEncoder().encode(content).length} content bytes · phone checks actual NDEF size against tag capacity</small>
          <label className="overwrite-confirm"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />Replace all existing NDEF records on the tag I tap.</label>
          <button disabled={busy || Boolean(pending) || !confirmed || !content.trim()}>Write &amp; verify tag</button>
        </form><hr /><p className="section-label">03 / ERASE</p><h2>Empty this tag.</h2><p>Remove all NDEF links and text. The tag stays reusable and its UID stays unchanged. This does not securely wipe chip memory.</p><label className="overwrite-confirm"><input type="checkbox" checked={eraseConfirmed} onChange={(event) => setEraseConfirmed(event.target.checked)} />Erase all NDEF content on the tag I tap.</label><button className="danger-button" disabled={busy || Boolean(pending) || !eraseConfirmed} onClick={() => void start("ERASE")}>Erase NFC tag</button>
        <hr /><p className="section-label">04 / FORMAT</p>
        <h2>Format card for NDEF</h2>
        <p>Prepare a compatible blank card or clear an existing writable card. This removes its link, vCard or text. Passwords and sector keys stay in place.</p>
        <label className="overwrite-confirm"><input type="checkbox" checked={formatConfirmed} onChange={event => setFormatConfirmed(event.target.checked)} />I understand the next card I tap will lose its content.</label>
        <button className="danger-button" disabled={busy || Boolean(pending) || !formatConfirmed} onClick={() => void start("FORMAT")}>Format card</button>
        <p>Lift the card after the first tap. Tap it again to verify it is empty.</p>
        <p className="tool-footnote">These tools do not complete production jobs or approve QC. Changing a production card's physical content does not update its saved production records.</p>
      </section>
      <section className="panel tool-activity"><div className="activity-heading"><div><p className="section-label">LIVE ACTIVITY</p><h2>Phone &amp; desktop, together</h2></div><button className="text-button" onClick={() => void refresh().catch((error: Error) => setError(error.message))}>Refresh</button></div><p>Latest 20 operations from this station, kept for one hour while the API runs.</p>
        {sessions.length ? sessions.map((session) => <button className={`activity-row ${selected?.id === session.id ? "is-selected" : ""}`} key={session.id} onClick={() => { setSelectedId(session.id); setShowDetails(true); }}><span><strong>{session.protection ? session.protection.operation === "CHECK" ? "Check protection" : session.protection.operation === "PROTECT" ? "Protect NFC tag" : "Remove NFC protection" : session.utility?.operation === "FORMAT" ? "Format card" : session.utility?.operation === "ERASE" ? "Erase tag" : session.utility?.operation === "WRITE" ? `Write ${session.utility.recordType?.toLowerCase()}` : "Read tag"}</strong><small>{new Date(session.createdAt).toLocaleTimeString()} · {session.result?.uid ?? "Awaiting tag"}</small></span><span className={`pill ${session.state === "COMPLETED" ? "success" : session.state === "FAILED" ? "failure" : ""}`}>{session.state}</span></button>) : <div className="tool-empty"><span>↗</span><h3>Your next tap starts here.</h3><p>Start a read, write or erase from either device. Its result will appear here automatically.</p></div>}
      </section>
    </div>
    {selected?.result && showDetails ? <><div className="result-actions"><button className="secondary" onClick={() => void navigator.clipboard.writeText(JSON.stringify(selected.result, null, 2)).then(() => onMessage("Tag result copied.")).catch(() => onMessage("Clipboard unavailable. Use Export JSON."))}>Copy result</button><button className="secondary" onClick={exportResult}>Export JSON</button></div>{selected.result.errorCode ? <p className="tool-error" role="alert">{toolErrors[selected.result.errorCode] ?? selected.result.errorCode}</p> : null}{selected.protection ? <p>Tag {selected.result.uid || "unknown"} · {selected.protection.operation === "CHECK" && selected.state === "COMPLETED" ? protectionStatus(selected.result) : selected.state}. Use Read NFC tag to inspect its contents.</p> : <NfcInspector result={selected.result} onClose={() => setShowDetails(false)} />}</> : null}
  </section>;
}
