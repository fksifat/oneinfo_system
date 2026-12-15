import { useEffect, useState, type FormEvent } from "react";
import { NfcProtectionSchema, SaveNfcProtectionPasswordSchema } from "@oneinfo/contracts";
import { api, type Credentials } from "./api.js";

interface Session { id: string; state: string; result?: { uid: string; writable?: boolean; errorCode?: string; deviceMetadata?: { directory?: string; protectedSectors?: number; readOnlySectors?: number; keyRequiredSectors?: number; sectorNumber?: number; accessBits?: string; gpb?: number; failureStage?: string; failureReason?: string } }; protection?: { scope: string; operation: string } }
interface SavedPassword { saved: boolean; kind: "CUSTOM" | "KEY" | null; updatedAt: string | null }
interface Props {
  credentials: Credentials;
  onMessage: (message: string) => void;
}
export function protectionStatus(result: Session["result"]) {
  const count = result?.deviceMetadata?.protectedSectors;
  const readOnly = result?.deviceMetadata?.readOnlySectors;
  const keyed = result?.deviceMetadata?.keyRequiredSectors;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > 16) return "Protection unknown";
  const label = count === 0 ? "Unprotected" : count === 16 ? "All sectors restricted" : "Partially restricted";
  const detail = typeof readOnly === "number" && typeof keyed === "number" ? ` · ${readOnly} read-only · ${keyed} require a write key` : "";
  const android = result?.writable === undefined ? "" : ` · Android reports ${result.writable ? "writable" : "read-only"}`;
  const directory = result?.deviceMetadata?.directory;
  const layout = directory === "EMPTY" || directory === "ERASED" ? " · Empty directory" :
    directory === "OTHER" ? " · Nonstandard directory" : directory === "NDEF_AND_FREE" ? " · Partly allocated directory" : "";
  return `${label} · ${count}/16 sectors restricted${detail}${android}${layout}`;
}

function resultStatus(session: Session) {
  if (session.protection?.operation === "CHECK") return protectionStatus(session.result);
  return session.protection?.operation === "PROTECT" ? "Protected · All 16 sectors verified" : "Protection removed · All 16 sectors verified";
}

const protectionErrors: Record<string, string> = {
  UPDATE_ANDROID_APP_FOR_CHECK: "Install production app 0.4.8 or newer to check protection.",
  UPDATE_ANDROID_APP_FOR_TAG_PROTECTION: "Update the production phone app to 0.4.7 or newer and start a new request.",
  PROTECTION_FAILED_CHECK_TAG_AND_RETRY_SAME_PASSWORD: "The phone could not communicate with the tag or its existing key differs. Keep it still and retry with the SAME password. Already-protected cards need their original password.",
  PROTECTION_INTERRUPTED_RETRY_SAME_PASSWORD: "Protection was interrupted and some sectors may already be changed. Keep the tag still and retry with the SAME password; do not generate a different one.",
  WRONG_PASSWORD_OR_ISSUER_KEY: "The phone could not authenticate this sector. No sectors were changed in this attempt. If you know the original password or issuer key, enter it for this tag only. Keep the workstation password unchanged.",
  ONLY_NDEF_CLASSIC_1K_SUPPORTED: "This tag is not a supported MIFARE Classic 1K card.",
  ONLY_DEDICATED_NDEF_CARDS_SUPPORTED: "The directory does not list all sectors as NDEF. No sector changed. Use Check protection to inspect the layout. Do not format a card with a contact you need to keep.",
  PROTECTION_NOT_VERIFIED: "The phone did not verify protection. Use the updated Oneinfo app and retry with the same password.",
  NDEF_CONTENT_NOT_VERIFIED: "The directory is blank and the phone could not match the NFC message to the data sectors. No sector was changed. Keep your vCard and do not format.",
  UNSUPPORTED_NDEF_SECTOR_KEY: "The phone could not read a sector using the standard NDEF or factory configuration. No sector changed. Check the tag with companion 0.5.6 or newer.",
  UNSUPPORTED_NDEF_LAYOUT: "Unsupported sector configuration. No sector changed.",
  UNSUPPORTED_MAD_LAYOUT: "The NFC application directory is incompatible. No sector changed.",
  UNSUPPORTED_SECTOR_ACCESS_BITS: "This card uses a sector access layout that has not been approved for protection. No sector was changed. Read the diagnostic below before retrying.",
};

export function NfcProtection({ credentials, onMessage }: Props) {
  const [password, setPassword] = useState("");
  const [format, setFormat] = useState<"CUSTOM" | "KEY">("CUSTOM");
  const [acknowledged, setAcknowledged] = useState(false);
  const [savedPassword, setSavedPassword] = useState<SavedPassword | null>(null);
  const [useSaved, setUseSaved] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState("");
  const pending = Boolean(session && ["PENDING", "READING"].includes(session.state));
  useEffect(() => {
    let disposed = false;
    setLoading(true);
    void Promise.all([
      api<SavedPassword>("/api/v1/local-nfc/protection-password", {}, credentials),
      api<{ items: Session[] }>("/api/v1/local-nfc/utility-sessions", {}, credentials),
    ]).then(([result, history]) => {
      if (disposed) return;
      setSavedPassword(result);
      setUseSaved(result.saved);
      setSession(history.items.find(item => item.protection?.scope === "TAG") ?? null);
    })
      .catch(error => { if (!disposed) setError(error instanceof Error ? error.message : "Could not load shared password settings"); })
      .finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [credentials]);

  useEffect(() => {
    if (!pending || !session) return;
    let disposed = false, loading = false;
    const sync = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await api<Session>(`/api/v1/local-nfc/read-sessions/${session.id}`, {}, credentials);
        if (disposed) return;
        setSession(result);
        setError("");
        if (result.state === "COMPLETED") {
          onMessage(`Tag ${result.result?.uid} · ${resultStatus(result)}`);
        } else if (result.state === "FAILED") {
          const code = result.result?.errorCode;
          if (result.protection?.operation === "CHECK") {
            const sector = result.result?.deviceMetadata?.sectorNumber;
            const where = sector === undefined ? "" : ` at sector ${sector}`;
            const android = result.result?.writable === undefined ? "" : ` Android reports ${result.result.writable ? "writable" : "read-only"}.`;
            if (code === "UNSUPPORTED_NDEF_SECTOR_KEY" || code === "UNSUPPORTED_SECTOR_ACCESS_BITS") {
              setError(`Tag ${result.result?.uid} · Protection unknown. The phone could not verify write access${where}.${android} No data changed. For reset tags use companion 0.4.9 or newer.`);
              return;
            }
            setError(code === "UPDATE_ANDROID_APP_FOR_CHECK" ? protectionErrors[code]! :
              `Protection unknown.${android} No changes made. Hold a supported tag still and retry. (${code ?? "Request expired"})`);
            return;
          }
          const detail = result.result?.deviceMetadata;
          const layout = code === "UNSUPPORTED_NDEF_SECTOR_KEY" && detail?.sectorNumber !== undefined ? ` Sector ${detail.sectorNumber}.`
            : ["UNSUPPORTED_SECTOR_ACCESS_BITS", "UNSUPPORTED_NDEF_LAYOUT", "WRONG_PASSWORD_OR_ISSUER_KEY"].includes(code ?? "") && detail?.sectorNumber !== undefined
            ? ` Sector ${detail.sectorNumber}: access ${detail.accessBits}, GPB ${detail.gpb?.toString(16).toUpperCase().padStart(2, "0")}.` : "";
          setError((code ? protectionErrors[code] ?? code : "Operation expired. Read the tag and retry with the same password if protection was interrupted.") + layout + (detail?.failureStage ? ` Stage ${detail.failureStage}${detail.sectorNumber !== undefined ? `, sector ${detail.sectorNumber}` : ""}: ${detail.failureReason}.` : ""));
        }
      } catch (error) { if (!disposed) setError(error instanceof Error ? error.message : "Could not check protection status"); }
      finally { loading = false; }
    };
    void sync();
    const timer = window.setInterval(() => void sync(), 2000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [session?.id, pending, credentials, onMessage]);

  const enteredPassword = () => format === "KEY" ? { keyHex: password } : { password };
  const saveForAll = async () => {
    setError("");
    const input = SaveNfcProtectionPasswordSchema.safeParse({ ...enteredPassword(), confirmed: acknowledged });
    if (!input.success) { setError(input.error.issues[0]?.message ?? "Enter and back up your password first."); return; }
    setSubmitting(true);
    try {
      const result = await api<SavedPassword>("/api/v1/local-nfc/protection-password", { method: "PUT", body: JSON.stringify(input.data) }, credentials);
      setSavedPassword(result); setUseSaved(true); setPassword(""); setAcknowledged(false);
      onMessage("Shared NFC password saved encrypted on this workstation. It will be reused for every card you protect here. Existing tags were not changed.");
    } catch (error) { setError(error instanceof Error ? error.message : "Could not save the shared password"); }
    finally { setSubmitting(false); }
  };
  const start = async (operation: "CHECK" | "PROTECT" | "UNPROTECT") => {
    setError("");
    const input = NfcProtectionSchema.safeParse(operation === "CHECK" ? { scope: "TAG", operation } : { scope: "TAG", operation, ...(useSaved ? { useSavedPassword: true } : enteredPassword()), confirmed: useSaved || acknowledged });
    if (!input.success) { setError("Enter a custom password (8–128 characters) or the existing 12-character NFC key, and confirm it is backed up."); return; }
    setSubmitting(true);
    try {
      const result = await api<Session>("/api/v1/local-nfc/protection-sessions", { method: "POST", body: JSON.stringify(input.data) }, credentials);
      setSession(result);
      onMessage(operation === "CHECK" ? "Tap the tag to check protection. No changes will be made." : `Request queued. Tap only the tag you want to ${operation === "PROTECT" ? "protect" : "unlock"}.`);
    } catch (error) { setError(error instanceof Error ? error.message : "Could not start protection"); }
    finally { setSubmitting(false); }
  };
  const cancel = async () => {
    if (!session || session.state !== "PENDING") return;
    try {
      await api(`/api/v1/local-nfc/utility-sessions/${session.id}/cancel`, { method: "POST" }, credentials);
      setSession(current => current ? { ...current, state: "CANCELLED" } : null);
    } catch (error) { setError(error instanceof Error ? error.message : "Could not cancel"); }
  };

  return <section className="nfc-protection" aria-label="NFC rewrite protection">
    <p className="section-label">NFC REWRITE PROTECTION</p>
    <h3>Check, protect or unlock the next tag you tap</h3>
    <p>Works on all 16 sectors of a dedicated NDEF MIFARE Classic 1K tag. The selected card and batch are ignored. Links, vCards and other data stay readable.</p>
    {session?.state === "COMPLETED" && <p role="status"><strong>Last tap · {session.result?.uid}</strong> · {resultStatus(session)}</p>}
    {session?.state === "COMPLETED" && session.protection?.operation === "CHECK" &&
      (session.result?.deviceMetadata?.protectedSectors ?? 0) > 0 &&
      <small>The check found restricted writes. It does not verify the password. To restore writing, choose Remove protection with the original credential, then check again for 0/16.</small>}
    {loading ? <p role="status">Loading saved password settings…</p> : null}
    <form onSubmit={(event: FormEvent) => { event.preventDefault(); void start("PROTECT"); }}>
      <fieldset disabled={submitting || pending || loading}>
        {savedPassword?.saved ? <label className="checkbox-label"><input type="checkbox" checked={useSaved} onChange={event => { setUseSaved(event.target.checked); setError(""); }} />Use the saved password for all cards on this workstation</label> : null}
        {useSaved ? <p role="status">Saved {savedPassword?.kind === "KEY" ? "NFC key" : "custom password"} selected. No need to enter it again when changing cards or restarting Oneinfo.</p> : <>
          <label>Password format<select value={format} onChange={event => { setFormat(event.target.value as "CUSTOM" | "KEY"); setPassword(""); setAcknowledged(false); }}><option value="CUSTOM">Custom text password</option><option value="KEY">Existing 12-character NFC key</option></select></label>
          <label>{format === "CUSTOM" ? "Your custom password · 8–128 characters" : "Existing NFC key · 12 hexadecimal characters"}<input type="password" autoComplete="off" spellCheck={false} minLength={format === "KEY" ? 12 : 8} maxLength={format === "KEY" ? 12 : 128} pattern={format === "KEY" ? "[0-9A-Fa-f]{12}" : undefined} value={password} onChange={event => { setPassword(event.target.value); setAcknowledged(false); }} /></label>
          <button type="button" className="secondary" onClick={() => { setPassword(Array.from(crypto.getRandomValues(new Uint8Array(format === "KEY" ? 6 : 12)), byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase()); setAcknowledged(false); }}>Generate password</button>
          <button type="button" className="secondary" disabled={!password} onClick={() => void navigator.clipboard.writeText(password).then(() => onMessage("Password copied. Save it in your password manager.")).catch(() => setError("Clipboard unavailable. Enter and save your own password."))}>Copy password</button>
          <label className="checkbox-label"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />I have backed up this password and will retry with the SAME password if a tap is interrupted.</label>
          <button type="button" className="secondary" disabled={!acknowledged} onClick={() => void saveForAll()}>Save password for all cards</button>
        </>}
        <div className="actions">
          <button type="button" className="secondary" onClick={() => void start("CHECK")}>Check protection</button>
          <button type="submit" disabled={!useSaved && !acknowledged}>Protect NFC tag</button>
          <button type="button" className="secondary" disabled={!useSaved && !acknowledged} onClick={() => void start("UNPROTECT")}>Remove protection</button>
        </div>
        <small>Check protection is read-only. No password is required.</small>
      </fieldset>
    </form>
    {pending ? <p role="status">{session?.state === "PENDING" ? "Waiting for the production phone. " : "Tap only the intended tag and hold it still until completion."}{session?.state === "PENDING" ? <button className="text-button" onClick={() => void cancel()}>Cancel waiting request</button> : null}</p> : null}
    {error ? <p className="tool-error" role="alert">{error}</p> : null}
    <small>Changing the saved password does not change existing tags: remove their protection with the original password first. Saved keys stay encrypted on this PC, outside the cloud database; keep your password and workstation backup. MIFARE Classic protection does not prevent cloning or key-recovery attacks.</small>
  </section>;
}
