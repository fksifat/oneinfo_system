import { ActivationFollowUp, CardLookup, NeedsAttention, WorkQueue } from "./AdminWork.js";
import { BatchReprint } from "./BatchReprint.js";
import { productionUrl as PRODUCTION_URL, workstationLink } from "./admin-links.js";
import { Orders } from "./Orders.js";
import { AdminTrackingHub } from "./AdminTrackingHub.js";
import { AdminLoading } from "./AdminLoading.js";
import { Products } from "./Products.js";
import { Reviews } from "./Reviews.js";
import oneinfoLogo from "../../../sites/storefront/assets/oneinfo-logo.svg";
import { useCallback, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { ADMIN_READ_TIMEOUT, api } from "./api.js";
import { CoverPhotoEditor } from "./CoverPhotoEditor.js";
import { ProfilePhoto } from "./ProfilePhoto.js";
import { ProfileView, ProfileSkeleton, WhatsAppIcon, type PublicProfileData } from "./ProfileView.js";
import { CardPassport } from "./CardPassport.js";
import { CardPortal, PROFILE_THEMES } from "./CardPortal.js";
import { TeamAdmin, TeamPortal } from "./TeamPortal.js";
import { ActivationCode } from "./ActivationCode.js";
import { CreateAdminProfileSchema, HttpUrlSchema, PROFILE_ABOUT_HEADING_MAX_LENGTH, PROFILE_ABOUT_MAX_SECTIONS, PROFILE_BIO_MAX_LENGTH, UpdateAdminProfileSchema, type ProfileTheme } from "@oneinfo/contracts";

type View = "orders" | "custom-orders" | "tracking" | "products" | "reviews" | "overview" | "profiles" | "cards" | "assigned" | "batches" | "stations" | "audit" | "production" | "companies";
const nav: { id: View; label: string; icon: string }[] = [
  { id: "overview", label: "Overview", icon: "◫" }, { id: "products", label: "Products", icon: "▣" },
  { id: "orders", label: "Orders", icon: "≡" }, { id: "tracking", label: "Card pipeline", icon: "→" }, { id: "reviews", label: "Reviews", icon: "☆" }, { id: "profiles", label: "Client profiles", icon: "◎" },
  { id: "cards", label: "Cards & inventory", icon: "▱" }, { id: "assigned", label: "Assigned cards", icon: "◎" }, { id: "batches", label: "Production batches", icon: "▦" },
  { id: "production", label: "NFC & QR operations", icon: "⌁" }, { id: "stations", label: "Stations", icon: "⌂" },
  { id: "audit", label: "Audit history", icon: "≡" },
  { id: "companies", label: "Companies", icon: "▦" },
];
const currentView = () => nav.find(item => item.id === window.location.hash.slice(1))?.id ?? "overview";
const dashboardViews = new Set<View>(["overview", "profiles", "cards", "assigned", "batches", "stations", "audit"]);
const navGroups: { label: string; pages: View[] }[] = [
  { label: "Workspace", pages: ["overview", "orders", "tracking", "products", "reviews"] },
  { label: "Production", pages: ["cards", "assigned", "batches", "production", "stations"] },
  { label: "People & activity", pages: ["profiles", "companies", "audit"] },
];


interface Overview {
  profiles: number;
  cards: number;
  batches: number;
  stations: number;
  stationsOnline?: number;
  pendingJobs: number;
  qrArtifacts: number;
  nfcAttempts: number;
  inventory: Record<string, number>;
  attention?: Record<string, number>;
  stockAlerts?: { name: string; remaining: number }[];
}

interface ProfileLink { id?: string; label: string; url: string; sortOrder: number; active: boolean }
interface Profile {
  temporary?: boolean;
  handle?: string | null;
  id: string;
  publicSlug: string;
  displayName: string;
  headline: string;
  company: string;
  bio: string;
  phone: string;
  email: string;
  website: string;
  avatarUrl: string;
  theme: ProfileTheme;
  published: boolean;
  profileMode?: NonNullable<PublicProfileData["profile"]["profileMode"]>;
  modeContent?: PublicProfileData["profile"]["modeContent"];
  links?: ProfileLink[];
  cards?: Card[];
}

interface Card {
  id: string;
  batchId: string;
  publicSlug: string;
  canonicalUrl: string;
  profileId: string | null;
  customerAccountId: string | null;
  companyId: string | null;
  claimedAt: string | null;
  lifecycleStatus: string;
  qrStatus: string;
  nfcStatus: string;
  qcStatus: string;
  inventoryStatus: string;
  createdAt: string;
}

interface CardRow { card: Card; profileName: string | null; imageData: string | null; activationCodeIssuedAt: string | null }
interface Batch { printConfirmedAt: string | null; id: string; batchCode: string; productVariantId: string; plannedQuantity: number; status: string; createdAt: string; total: number; qrGenerated: number; nfcWritten: number; qcPassed: number }
interface Station { id: string; stationCode: string; name: string; status: string; lastSeenAt: string | null; createdAt: string; online: boolean; unfinishedJobs: number; currentJob?: { type: string; status: string; publicSlug: string; cardId: string; batchId: string } | null }
interface Audit { id: string; action: string; targetType: string; targetId: string; createdAt: string }

interface ProfileDraft {
  temporary?: boolean;
  publicSlug: string;
  displayName: string;
  headline: string;
  company: string;
  bio: string;
  phone: string;
  email: string;
  website: string;
  avatarUrl: string;
  theme: ProfileTheme;
  published: boolean;
  profileMode?: NonNullable<PublicProfileData["profile"]["profileMode"]>;
  modeContent?: PublicProfileData["profile"]["modeContent"];
  links: ProfileLink[];
}

const blankProfile: ProfileDraft = {
  publicSlug: "",
  displayName: "",
  headline: "",
  company: "",
  bio: "",
  phone: "",
  email: "",
  website: "",
  avatarUrl: "",
  theme: "MIDNIGHT",
  published: false,
  modeContent: {},
  links: [] as ProfileLink[],
};

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]).join("").toUpperCase() || "OI";
}

function ProfileMediaImage({ src, className }: { src: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : <img src={src} alt="" className={className} loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

function changedFields(next: object, initial: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(next).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(initial[key])));
}

function formatDate(value: string | null) {
  return value ? new Intl.DateTimeFormat("en-BD", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : "Never";
}

function NavIcon({ name }: { name: string }) {
  const common = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true" {...common}>
    {name === "overview" ? <><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.5" /></> : null}
    {name === "products" ? <><path d="m12 3.8 8.2 4.3v7.8L12 20.2l-8.2-4.3V8.1L12 3.8Z" /><path d="m3.9 8.2 8.1 4.3 8.1-4.3M12 12.5v7.3" /></> : null}
    {name === "orders" ? <><path d="M7 3.5h10l3 3v14H4v-17h3Z" /><path d="M8 10h8M8 14h8M8 18h5" /></> : null}
    {name === "custom-orders" ? <path d="m12 2 2.4 5.6L20 10l-4.2 4 1.2 5.8L12 17l-5 2.8 1.2-5.8L4 10l5.6-2.4L12 2Z" /> : null}
    {name === "tracking" ? <><path d="M4 12h14m-5-5 5 5-5 5" /><circle cx="4" cy="12" r="1.5" /></> : null}
    {name === "reviews" ? <path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.2 1 5.9-5.2-2.8-5.2 2.8 1-5.9-4.3-4.2 5.9-.9L12 3.5Z" /> : null}
    {name === "profiles" ? <><circle cx="9" cy="8" r="3.2" /><path d="M3.5 20c.3-3.4 2.1-5.2 5.5-5.2s5.2 1.8 5.5 5.2M16 5.3a3.2 3.2 0 0 1 0 6.1M17 14.9c2.2.5 3.4 2.2 3.6 5.1" /></> : null}
    {name === "cards" || name === "assigned" ? <><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="8.5" cy="11" r="2" /><path d="M5.5 16c.4-1.5 1.4-2.2 3-2.2s2.6.7 3 2.2M14 10h4M14 14h4" /></> : null}
    {name === "batches" ? <><path d="m12 3.5 8 4.2-8 4.2-8-4.2 8-4.2Z" /><path d="m4 12 8 4.2 8-4.2M4 16.3l8 4.2 8-4.2" /></> : null}
    {name === "production" ? <><path d="M7 7a7 7 0 0 1 11.8 4.9M17 17a7 7 0 0 1-11.8-4.9" /><path d="M18.8 7v4.9h-4.9M5.2 17v-4.9h4.9" /><path d="M10 10h.01M14 14h.01" /></> : null}
    {name === "stations" ? <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8M12 17v4M7 8h10" /></> : null}
    {name === "audit" ? <><path d="M5 4.5h10l4 4V20H5V4.5Z" /><path d="M14.5 4.8v4h4M8 12h8M8 15.5h8M8 19h5" /></> : null}
    {name === "companies" ? <><path d="M5 20V8h6V4h8v16H5Z" /><path d="M8 11v1m0 3v1m6-9v1m0 3v1m0 3v1" /></> : null}
  </svg>;
}

function PublicProfile({ slug }: { slug: string }) {
  const [data, setData] = useState<{ profile: Profile; links: ProfileLink[] } | null>(null);
  const [error, setError] = useState("");

  const loadPublic = useCallback(() => {
    setError("");
    const token = localStorage.getItem("oneinfo.admin.token") ?? undefined;
    api<{ profile: Profile; links: ProfileLink[] }>(`/api/v1/profiles/public/${encodeURIComponent(slug)}`, token)
      .then(setData)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Profile unavailable"));
  }, [slug]);

  useEffect(() => {
    loadPublic();
  }, [loadPublic]);

  if (!data) return <ProfileSkeleton error={error} onRetry={loadPublic} />;
  return <ProfileView data={data} />;
}

function NamedProfile({ handle }: { handle: string }) {
  const [data, setData] = useState<(import("./ProfileView.js").PublicProfileData & {
    cardSlug: string | null;
    canShareContact?: boolean;
    crmEnabled?: boolean;
  })>();
  const [error, setError] = useState("");

  const loadNamed = useCallback(() => {
    setError("");
    const token = localStorage.getItem("oneinfo.admin.token") ?? undefined;
    api<NonNullable<typeof data>>(`/api/v1/profiles/handle/${encodeURIComponent(handle)}`, token)
      .then(result => setData(result))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "This profile is unavailable. Check the link or contact the card owner."));
  }, [handle]);

  useEffect(() => {
    loadNamed();
  }, [loadNamed]);

  if (!data) return <ProfileSkeleton error={error} onRetry={loadNamed} />;
  return data.cardSlug ? (
    <CardPortal
      slug={data.cardSlug}
      initialCard={{
        status: "PROFILE",
        profile: data.profile,
        links: data.links,
        canShareContact: data.canShareContact,
        crmEnabled: data.crmEnabled,
      }}
    />
  ) : (
    <ProfileView data={data} />
  );
}

export function App() {
  if (/^\/team\/?$/.test(window.location.pathname)) return <TeamPortal />;
  const cardPath = window.location.pathname.match(/^\/c\/([A-Za-z0-9_-]{1,64})(?:\/(?:signup|login|edit))?\/?$/);
  if (cardPath) return <CardPortal slug={cardPath[1]!} />;
  const namedPath = window.location.pathname.match(/^\/([A-Za-z0-9]{1,64})\/?$/);
  if (namedPath && !["admin", "team", "dashboard", "health", "api", "c", "products"].includes(namedPath[1]!.toLowerCase())) return <NamedProfile handle={namedPath[1]!} />;
  const profileSlug = new URLSearchParams(window.location.search).get("profile");
  if (profileSlug) return <PublicProfile slug={profileSlug} />;

  const productionLocation = new URL(PRODUCTION_URL, window.location.href);
  const embedProduction = productionLocation.hostname === window.location.hostname && productionLocation.protocol === window.location.protocol;

  const [token, setToken] = useState(() => localStorage.getItem("oneinfo.admin.token") ?? "");
  const [view, setView] = useState<View>(currentView);
  const [ordersSettingsOpen, setOrdersSettingsOpen] = useState(false);

  const [overview, setOverview] = useState<Overview | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [cards, setCards] = useState<CardRow[]>([]);
  const [cardPages, setCardPages] = useState(1);
  const [moreCards, setMoreCards] = useState(false);
  const [inventoryFilter, setInventoryFilter] = useState("");
  const [printFilter, setPrintFilter] = useState("all");
  const [stationFilter, setStationFilter] = useState("all");
  const [draftProfiles, setDraftProfiles] = useState(false);
  const [reprintBatch, setReprintBatch] = useState("");
  const [batches, setBatches] = useState<Batch[]>([]);
  const [stations, setStations] = useState<Station[]>([]);
  const [audits, setAudits] = useState<Audit[]>([]);
  const [editing, setEditing] = useState<(ProfileDraft & { id?: string }) | null>(null);
  const originalProfile = useRef<ProfileDraft | null>(null);
  const [profileError, setProfileError] = useState("");
  const [message, setMessage] = useState("System ready");
  const [busy, setBusy] = useState(false);
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [search, setSearch] = useState("");
  const [listPage, setListPage] = useState(1);
  const [listQuery, setListQuery] = useState("");
  const [listMore, setListMore] = useState({ profiles: false, batches: false, audit: false });
  useEffect(() => { const timer = setTimeout(() => { setListQuery(search); setListPage(1); setCardPages(1); }, 300); return () => clearTimeout(timer); }, [search]);
  const [syncError, setSyncError] = useState("");
  const [lastSynced, setLastSynced] = useState("");
  const [loadedView, setLoadedView] = useState<View>();
  const refreshRequest = useRef<AbortController | undefined>(undefined);
  const dashboardView = dashboardViews.has(view);
  const sectionReady = loadedView === view;
  useEffect(() => {
    const changed = () => {
      const nextView = currentView();
      if (nextView !== view) {
        setView(nextView);
        setSearch("");
        setListQuery("");
        setListPage(1);
        setCardPages(1);
        setReprintBatch("");
      }
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, [view]);

  useEffect(() => {
    const expired = () => { localStorage.removeItem("oneinfo.admin.token"); setToken(""); };
    window.addEventListener("oneinfo-session-expired", expired);
    return () => window.removeEventListener("oneinfo-session-expired", expired);
  }, []);
  useEffect(() => { setOrdersSettingsOpen(false); }, [view]);


  const bootstrap = async () => {
    setBusy(true);
    try {
      const response = await api<{ accessToken: string }>("/api/v1/dev/token", undefined, { method: "POST" });
      localStorage.setItem("oneinfo.admin.token", response.accessToken);
      setToken(response.accessToken);
      setMessage("Development administrator authenticated");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Authentication failed");
    } finally { setBusy(false); }
  };

  const refresh = useCallback(async (replacePending = false) => {
    if (!token || currentView() !== view || (refreshRequest.current && !replacePending)) return;
    refreshRequest.current?.abort();
    const request = new AbortController();
    refreshRequest.current = request;
    const deadline = window.setTimeout(() => request.abort(), ADMIN_READ_TIMEOUT);
    const read = <T,>(path: string) => api<T>(path, token, { signal: request.signal });
    const listParams = `?page=${listPage}&query=${encodeURIComponent(listQuery)}`;
    try {
      const [summary, profileList, cardList, batchList, stationList, auditList] = await Promise.all([
        view === "overview" ? read<Overview>("/api/v1/admin/overview") : undefined,
        view === "profiles" ? read<{ items: Profile[]; hasMore: boolean }>(`/api/v1/profiles${listParams}${draftProfiles ? "&visibility=draft" : ""}`) : undefined,
        view === "cards" || view === "assigned" ? (async () => {
          const items: CardRow[] = [];
          let hasMore = true;
          for (let page = 0; page < cardPages && hasMore; page++) {
            const response = await read<{ items: CardRow[]; hasMore: boolean }>(`/api/v1/admin/cards?assignment=${view === "assigned" ? "assigned" : "inventory"}&query=${encodeURIComponent(listQuery)}${view === "cards" && inventoryFilter ? `&status=${inventoryFilter}` : ""}${items.length ? `&beforeId=${items.at(-1)!.card.id}` : ""}`);
            items.push(...response.items); hasMore = response.hasMore;
          }
          return { items, hasMore };
        })() : undefined,
        view === "batches" ? read<{ items: Batch[]; hasMore: boolean }>(`/api/v1/admin/batches${listParams}&print=${printFilter}`) : undefined,
        view === "stations" ? read<{ items: Station[] }>("/api/v1/admin/stations") : undefined,
        view === "audit" ? read<{ items: Audit[]; hasMore: boolean }>(`/api/v1/admin/audit-logs${listParams}`) : undefined,
        dashboardView ? undefined : read("/health"),
      ]);
      if (refreshRequest.current !== request) return;
      if (summary) setOverview(summary);
      if (profileList) setProfiles(profileList.items);
      if (profileList || batchList || auditList) setListMore(current => ({ profiles: profileList?.hasMore ?? current.profiles, batches: batchList?.hasMore ?? current.batches, audit: auditList?.hasMore ?? current.audit }));
      if (cardList) { setCards(cardList.items); setMoreCards(cardList.hasMore); }
      if (batchList) setBatches(batchList.items);
      if (stationList) setStations(stationList.items);
      if (auditList) setAudits(auditList.items);
      setLoadedView(view);
      setSyncError("");
      setLastSynced(new Date().toLocaleTimeString());
    } catch (error) {
      if (refreshRequest.current !== request) return;
      setSyncError(request.signal.aborted ? "The request timed out."
        : error instanceof Error ? error.message : "Could not refresh data");
    } finally {
      window.clearTimeout(deadline);
      if (refreshRequest.current === request) refreshRequest.current = undefined;
    }
  }, [token, cardPages, listPage, listQuery, view, dashboardView, draftProfiles, inventoryFilter, printFilter]);

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => void refresh(), 5000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      refreshRequest.current?.abort();
      refreshRequest.current = undefined;
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const editProfile = async (profile: Profile) => {
    setProfileError("");
    setBusy(true);
    try {
      const detail = await api<Profile>(`/api/v1/profiles/${profile.id}`, token);
      const draft = { ...blankProfile, ...detail, links: detail.links ?? [] };
      originalProfile.current = draft;
      setEditing(draft);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not load profile"); }
    finally { setBusy(false); }
  };

  const saveProfile = async () => {
    if (!editing || busy) return;
    setProfileError("");
    const parsed = (editing.id ? UpdateAdminProfileSchema : CreateAdminProfileSchema).safeParse({
      ...editing, links: editing.links.filter(link => link.label.trim() || link.url.trim()),
    });
    if (!parsed.success) { setProfileError(parsed.error.issues[0]?.message ?? "Check your profile details."); return; }
    setBusy(true);
    try {
      const { id } = editing;
      let payload: object = parsed.data;
      if (id && originalProfile.current) {
        const { modeContent, ...fields } = parsed.data;
        const { modeContent: originalMode, ...originalFields } = UpdateAdminProfileSchema.parse(originalProfile.current);
        const modeChanges = changedFields(modeContent ?? {}, originalMode ?? {});
        payload = { ...changedFields(fields, originalFields), ...(Object.keys(modeChanges).length ? { modeContent: modeChanges } : {}) };
      }
      const saved = id
        ? await api<Profile>(`/api/v1/profiles/${id}`, token, { method: "PATCH", body: JSON.stringify(payload) })
        : await api<Profile>("/api/v1/profiles", token, { method: "POST", body: JSON.stringify(payload) });
      setEditing(null);
      setMessage(`${saved.displayName} saved`);
      await refresh(true);
    } catch (error) { setProfileError(error instanceof Error ? error.message : "Could not save profile"); }
    finally { setBusy(false); }
  };

  const recoverStation = async (station: Station) => {
    if (!window.confirm(`Stop all writers at ${station.stationCode} first. Revoke its access and return unfinished jobs to the queue? Register a new station before continuing.`)) return;
    setBusy(true);
    try {
      const result = await api<{ recovered: number }>(`/api/v1/admin/stations/${station.id}/recover-jobs`, token, { method: "POST" });
      setMessage(`${result.recovered} jobs recovered. Register a new station before continuing.`); await refresh(true);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Job recovery failed."); }
    finally { setBusy(false); }
  };
  const revokeStation = async (station: Station) => {
    if (!window.confirm(`Revoke ${station.stationCode}? Its connected devices will lose access until the workstation is registered again.`)) return;
    setBusy(true);
    try {
      await api(`/api/v1/admin/stations/${station.id}/revoke`, token, { method: "POST" });
      setMessage(`${station.stationCode} revoked`);
      await refresh(true);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not revoke station"); }
    finally { setBusy(false); }
  };

  const filteredProfiles = profiles;
  const shownStations = stations.filter(station => `${station.stationCode} ${station.name}`.toLowerCase().includes(search.toLowerCase()) &&
    (stationFilter === "all" || (stationFilter === "online" ? station.online : stationFilter === "revoked" ? station.status === "REVOKED" : station.status === "ACTIVE" && !station.online)));
  const currentGroupLabel = navGroups.find(g => g.pages.includes(view))?.label ?? "Workspace";

  if (!token) return (
    <div className="auth-page">
      <section className="auth-card">
        <div className="logo"><img src={oneinfoLogo} alt="Oneinfo" /></div>
        <p className="eyebrow">CONTROL CENTER</p>
        <h1>Run the entire card lifecycle.</h1>
        <p>Manage client profiles, cards, production batches, NFC/QR operations, stations, inventory, and audit history.</p>
        {import.meta.env.VITE_OPERATOR_LOGIN === "password" ? <form className="admin-login" onSubmit={event => {
          event.preventDefault(); if (busy) return; setBusy(true); setMessage("");
          void api<{ accessToken: string }>("/api/v1/auth/login", undefined, { method: "POST", body: JSON.stringify({ email: loginEmail, password: loginPassword }) })
            .then(result => { localStorage.setItem("oneinfo.admin.token", result.accessToken); setToken(result.accessToken); setLoginPassword(""); })
            .catch(error => setMessage(error instanceof Error ? error.message : "Could not sign in."))
            .finally(() => setBusy(false));
        }}>
          <label>Email<input type="email" autoComplete="username" required value={loginEmail} onChange={event => setLoginEmail(event.target.value)} /></label>
          <label>Password<input type="password" autoComplete="current-password" required maxLength={256} value={loginPassword} onChange={event => setLoginPassword(event.target.value)} /></label>
          <button disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        </form> : <><button disabled={busy} onClick={() => void bootstrap()}>Enter development workspace</button><small>Local development workspace</small></>}
        {message && <p role="alert">{message}</p>}
      </section>
      <aside className="auth-visual"><div className="auth-card-art"><span>ONEINFO</span><strong>CONTROL<br />CENTER</strong><small>IDENTITY · PRODUCTION · INVENTORY</small></div></aside>
    </div>
  );


  return (
    <div className="control-shell">
      <aside className="sidebar">
        <div className="logo light"><img src={oneinfoLogo} alt="Oneinfo" /></div>
        <nav aria-label="Admin pages">{navGroups.map(group => <div className="admin-nav-group" key={group.label}>
          <p>{group.label}</p>
          {group.pages.map(id => {
            const item = nav.find(page => page.id === id)!;
            return <button key={id} aria-current={view === id ? "page" : undefined} className={view === id ? "active" : ""} onClick={() => { window.location.hash = id; }}><NavIcon name={id} />{item.label}</button>;
          })}
        </div>)}</nav>
        <div className="sidebar-foot"><span className={`health-dot ${syncError ? "offline" : lastSynced ? "online" : ""}`}></span><div><strong>{syncError ? "API disconnected" : lastSynced ? "Live API connected" : "Connecting…"}</strong><small>{lastSynced ? `${dashboardView ? "Synced" : "Checked"} ${lastSynced} · every 5s` : "Connecting to shared production API"}</small></div></div>

      </aside>

      <main className="workspace">
        <header className="workspace-header">
          <div className="workspace-title-block">
            <span className="workspace-breadcrumb">{currentGroupLabel} <i aria-hidden="true">/</i> {nav.find((item) => item.id === view)?.label}</span>
            <h1>{nav.find((item) => item.id === view)?.label}</h1>
          </div>
          <div className="header-tools">{view === "orders" && <button className="quiet" onClick={() => setOrdersSettingsOpen(true)}>Settings</button>}{dashboardView && <button className="quiet" onClick={() => void refresh(true)}>Refresh</button>}<div className="user-chip" title="Operator: FA">FA</div></div>
        </header>
        {syncError && <div className="workspace-error" role="alert"><span>Live updates paused: {syncError}</span><button className="quiet" onClick={() => void refresh(true)}>Retry connection</button></div>}
        {dashboardView && !sectionReady && !syncError && <AdminLoading label={`Loading ${nav.find(item => item.id === view)?.label.toLowerCase()}…`} />}

        {view === "overview" && sectionReady && overview ? <section className="dashboard">
          {overview.attention && <NeedsAttention counts={overview.attention} />}
          {!!overview.stockAlerts?.length && (
            <div className="stock-alert-strip" role="alert">
              <div className="stock-alert-content">
                <span className="stock-alert-tag">STOCK ALERT</span>
                <div className="stock-alert-text">
                  {overview.stockAlerts.map((alert, index) => (
                    <span key={`${alert.name}-${index}`}>
                      <strong>{alert.name}</strong> · <b>{alert.remaining} remaining</b>
                    </span>
                  ))}
                </div>
              </div>
              <a href="#batches" className="stock-alert-action">Create batch ↗</a>
            </div>
          )}
          <div className="metric-grid">
            <Metric label="Client profiles" value={overview.profiles} detail="Digital identities" icon="ID" />
            <Metric label="Physical cards" value={overview.cards} detail={`${overview.inventory.SALEABLE ?? 0} saleable`} icon="QC" />
            <Metric label="Pending jobs" value={overview.pendingJobs} detail="Across QR, NFC and QC" highlight icon="⚡" />
            <Metric label="Stations online" value={overview.stationsOnline ?? 0} detail={`${overview.stations} active registrations`} icon="PC" />
          </div>
          <div className="dashboard-grid">
            <article className="panel lifecycle-panel"><div className="panel-head"><div><p className="eyebrow">CARD LIFECYCLE</p><h2>Production readiness</h2></div><span>{overview.cards} cards</span></div>
              <div className="lifecycle"><div><span>01</span><strong>{overview.batches}</strong><small>Batches</small></div><i></i><div><span>02</span><strong>{overview.qrArtifacts}</strong><small>QR artifacts</small></div><i></i><div><span>03</span><strong>{overview.nfcAttempts}</strong><small>NFC attempts</small></div><i></i><div><span>04</span><strong>{overview.inventory.SALEABLE ?? 0}</strong><small>Saleable</small></div></div>
            </article>
            <article className="panel inventory-panel"><div className="panel-head"><div><p className="eyebrow">INVENTORY</p><h2>Current state</h2></div></div>
              {Object.entries(overview.inventory).map(([status, value]) => <div className="inventory-row" key={status}><span>{status.replaceAll("_", " ")}</span><b>{value}</b></div>)}
              {Object.keys(overview.inventory).length === 0 ? <p className="empty">No inventory yet</p> : null}
            </article>
          </div>
        </section> : null}

        {view === "products" ? <Products token={token} /> : null}
        {view === "orders" || view === "custom-orders" ? <Orders token={token} customOnly={view === "custom-orders"} settingsOpen={ordersSettingsOpen} onSettingsOpenChange={setOrdersSettingsOpen} /> : null}
        {view === "tracking" ? <><WorkQueue token={token} /><AdminTrackingHub token={token} /></> : null}
        {view === "reviews" ? <Reviews token={token} /> : null}
        {view === "companies" ? <TeamAdmin token={token} /> : null}

        {view === "profiles" && sectionReady ? (
          <section className="client-profiles-view">
            <ActivationFollowUp token={token} />
            <div className="list-toolbar profiles-toolbar-console">
              <div className="profiles-search-wrap">
                <span className="search-glyph" aria-hidden="true">🔍</span>
                <input
                  type="search"
                  aria-label="Search client profiles"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search clients or profile slugs"
                />
              </div>
              <div className="profiles-filter-actions">
                <label className="profiles-filter-toggle">
                  <input
                    type="checkbox"
                    checked={draftProfiles}
                    onChange={event => { setDraftProfiles(event.target.checked); setListPage(1); }}
                  />
                  <span className="toggle-label">Unpublished only</span>
                </label>
                <button
                  type="button"
                  className="button-create-profile"
                  onClick={() => { setProfileError(""); setEditing({ ...blankProfile }); }}
                >
                  + New client profile
                </button>
              </div>
            </div>

            {filteredProfiles.length > 0 && (
              <div className="panel table-panel client-profile-table">
                <div className="data-table" role="region" aria-label="Client profiles table" tabIndex={0}>
                  <table aria-label="Client profiles">
                    <thead><tr>
                      <th scope="col">Client</th>
                      <th scope="col" className="client-profile-slug-col">Profile link</th>
                      <th scope="col">Status</th>
                      <th scope="col">Actions</th>
                    </tr></thead>
                    <tbody>{filteredProfiles.map(profile => {
                      const description = [profile.headline, profile.company].filter(Boolean).join(" · ") || profile.bio;
                      const slug = profile.handle || profile.publicSlug;
                      return (
                        <tr key={profile.id}>
                          <th scope="row">
                            <div className="client-profile-identity">
                              <div className="client-profile-avatar" aria-hidden="true">
                                {initials(profile.displayName)}
                                {profile.avatarUrl && <ProfileMediaImage key={profile.avatarUrl} src={profile.avatarUrl} />}
                              </div>
                              <div className="client-profile-name">
                                <strong>{profile.displayName}</strong>
                                {description && <small title={description}>{description}</small>}
                              </div>
                            </div>
                          </th>
                          <td className="client-profile-slug-col"><code title={slug}>{slug}</code></td>
                          <td><span className={"table-status-pill " + (profile.published ? "is-good" : "is-warn")}>
                            <span className="status-dot" />{profile.published ? "Published" : profile.temporary ? "Temporary" : "Draft"}
                          </span></td>
                          <td><div className="client-profile-actions">
                            <button type="button" onClick={() => void editProfile(profile)}>Edit</button>
                            <a href={profile.handle ? "/" + profile.handle : "?profile=" + profile.publicSlug} target="_blank" rel="noreferrer">
                              {profile.published ? "Open ↗" : "Preview ↗"}
                            </a>
                          </div></td>
                        </tr>
                      );
                    })}</tbody>
                  </table>
                </div>
              </div>
            )}

            {filteredProfiles.length === 0 ? (
              <Empty
                title="No client profiles"
                text="Clients create their profile after activating a QC-passed card with its private secret code. Administrators can also create standalone profiles."
                action="Create profile"
                onAction={() => setEditing({ ...blankProfile })}
              />
            ) : null}
          </section>
        ) : null}

        {(view === "cards" || view === "assigned") && sectionReady ? (
          <>
            <div className="production-controls">
              <label>Search cards<input type="search" maxLength={120} value={search} placeholder="Card code, link, client or batch" onChange={e => setSearch(e.target.value)} /></label>
              {view === "cards" && <label>Stock status<select value={inventoryFilter} onChange={e => { setInventoryFilter(e.target.value); setCardPages(1); }}><option value="">All stock</option><option value="NOT_READY">NFC / QC needed</option><option value="SALEABLE">Ready stock</option><option value="RESERVED">Reserved</option><option value="DISPATCHED">Dispatched</option></select></label>}
              <a href={view === "cards" ? "#assigned" : "#cards"} className="action-pill-link">{view === "cards" ? "View assigned cards" : "View available inventory"}</a>
            </div>
            <details className="production-lookup"><summary>Find a card across all batches and orders</summary><CardLookup token={token} /></details>
            <DataPanel
              title={view === "assigned" ? "Assigned client cards" : "Unassigned printed QR stock"}
              emptyText={search || (view === "cards" && inventoryFilter) ? "No cards match these filters." : view === "assigned" ? "No cards have been assigned to a client yet." : "No unassigned printed stock. Create and confirm a batch in the production console."}
              columns={["Card / QR", "Profile", "QR", "NFC", "QC", view === "assigned" ? "Card state" : "Inventory", view === "assigned" ? "Ownership" : "Next step"]}
              rows={cards.filter(({ card }) => Boolean(card.profileId || card.customerAccountId || card.companyId || card.claimedAt) === (view === "assigned")).map(({ card, profileName, imageData, activationCodeIssuedAt }) => [
                <div key={card.id} className="card-qr-cell">
                  <a href={card.canonicalUrl} target="_blank" rel="noreferrer" className="qr-thumb-anchor" title={"Open " + card.publicSlug}>
                    {imageData ? (
                      <div className="qr-thumb-box">
                        <img src={imageData} width="52" height="52" alt={"QR " + card.publicSlug} />
                      </div>
                    ) : (
                      <div className="qr-thumb-box qr-placeholder"><span>QR</span></div>
                    )}
                  </a>
                  <div className="card-qr-meta">
                    <a href={card.canonicalUrl} target="_blank" rel="noreferrer" className="card-slug-link">
                      <code>{card.publicSlug}</code>
                      <span className="external-glyph" aria-hidden="true">↗</span>
                    </a>
                    <div className="card-cell-actions">
                      <CardPassport cardId={card.id} token={token} />
                    </div>
                  </div>
                </div>,
                profileName ? (
                  <div className="card-profile-cell" key="profile">
                    <div className="profile-mini-avatar" aria-hidden="true">{initials(profileName)}</div>
                    <div className="profile-cell-meta">
                      <strong className="profile-cell-name">{profileName}</strong>
                      <small className="profile-cell-sub">Assigned identity</small>
                    </div>
                  </div>
                ) : (
                  <span className="awaiting-signup-pill" key="awaiting">
                    <span className="status-dot"></span>
                    {card.companyId ? "Company card" : view === "cards" ? "Unassigned stock" : "Awaiting signup"}
                  </span>
                ),
                <StatusBadge key="qr" value={card.qrStatus} />,
                <StatusBadge key="nfc" value={card.nfcStatus} />,
                <StatusBadge key="qc" value={card.qcStatus} />,
                <StatusBadge key="inv" value={view === "assigned" ? card.lifecycleStatus : card.inventoryStatus} />,
                view === "assigned" ? <span key="ownership" className="table-status-pill is-good">{card.companyId ? "Company assigned" : "Client assigned"}</span> : activationCodeIssuedAt ? <details key="legacy"><summary>Existing card code</summary><ActivationCode cardId={card.id} slug={card.publicSlug} token={token} issued claimed={false} ready={card.qcStatus === "PASSED"} /></details> : card.qcStatus === "PASSED" ? <a key="next" href="#orders">Use order secret slip</a> : <a key="next" href={workstationLink(card.batchId, card.id)} target="_blank" rel="noreferrer">{card.nfcStatus === "WRITTEN" ? "Complete QC" : "Write NFC"} ↗</a>
              ])}
            />
            {moreCards && (
              <div className="table-footer-action">
                <button className="quiet" onClick={() => setCardPages(count => count + 1)}>Load more {view === "assigned" ? "assigned cards" : "QR codes"}</button>
              </div>
            )}
          </>
        ) : null}
        {sectionReady && ["batches", "audit"].includes(view) && (
          <div className="search-filter-console">
            <label className="console-search-label">
              <span className="control-kicker">Search {view}</span>
              <div className="console-search-wrap">
                <span className="search-glyph" aria-hidden="true">🔍</span>
                <input
                  type="search"
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                  maxLength={120}
                  placeholder={view === "batches" ? "Search batch code or variant..." : "Search audit logs..."}
                />
              </div>
            </label>
          </div>
        )}
        {view === "batches" && sectionReady ? (
          <>
            <div className="production-controls">
              <label>Print confirmation<select value={printFilter} onChange={e => { setPrintFilter(e.target.value); setListPage(1); setReprintBatch(""); }}><option value="all">All batches</option><option value="pending">Awaiting print confirmation</option><option value="confirmed">Confirmed printed stock</option></select></label>
              <a href={`${PRODUCTION_URL}/#production`} target="_blank" rel="noreferrer" className="action-pill-link">Create batch in console ↗</a>
            </div>
            {reprintBatch && (
              <section className="panel operation-panel reprint-wrapper-panel" id="batch-reprint">
                <BatchReprint key={reprintBatch} batchId={reprintBatch} token={token} onClose={() => setReprintBatch("")} />
              </section>
            )}
            <DataPanel
              title="Production batches · live"
              emptyText={search || printFilter !== "all" ? "No batches match these filters." : "No batches yet. Create a batch in the production console."}
              columns={["Batch", "QR ready", "NFC written", "QC approved", "Print", "Workspace"]}
              rows={batches.map(batch => [
                <div key={batch.id} className="batch-identity-cell">
                  <div className="batch-icon-box" aria-hidden="true">
                    <span>📦</span>
                  </div>
                  <div className="batch-identity-meta">
                    <span className="batch-code-link">
                      <code>{batch.batchCode}</code>
                    </span>
                    <small className="batch-unit-caption">{batch.total} cards</small>
                  </div>
                </div>,
                <BatchProgress key="qr" current={batch.qrGenerated} total={batch.total} label="QR ready" />,
                <BatchProgress key="nfc" current={batch.nfcWritten} total={batch.total} label="NFC written" />,
                <BatchProgress key="qc" current={batch.qcPassed} total={batch.total} label="QC approved" />,
                <span key="print" className={`table-status-pill ${batch.printConfirmedAt ? "is-good" : "is-warn"}`}>{batch.printConfirmedAt ? "Print confirmed" : "Awaiting print"}</span>,
                <div key={batch.id} className="batch-workspace-actions">
                  <a href={workstationLink(batch.id)} target="_blank" rel="noreferrer" className="action-pill-link">
                    Open batch <span className="action-glyph">↗</span>
                  </a>
                  <button
                    type="button"
                    className="button-reprint-pill"
                    disabled={!batch.printConfirmedAt}
                    title={batch.printConfirmedAt ? "Reprint saved QR images" : "Confirm printing in the production console first"}
                    onClick={() => {
                      setReprintBatch(batch.id);
                      requestAnimationFrame(() => document.getElementById("batch-reprint")?.scrollIntoView({ block: "start" }));
                    }}
                  >
                    Reprint
                  </button>
                </div>
              ])}
            />
          </>
        ) : null}
        {view === "stations" && sectionReady ? (
          <section className="panel operation-panel stations-panel">
            <div className="panel-head stations-panel-head">
              <div>
                <span className="eyebrow">HARDWARE FLEET</span>
                <h2>Production stations</h2>
                <p>
                  Online means seen within the last 30 seconds. Revoking a station disconnects its phones.
                </p>
              </div>
              <span className="station-fleet-pill">
                <span className="status-dot"></span>
                {stations.filter(station => station.online).length} Online / {stations.length} Registered
              </span>
            </div>

            <div className="production-controls">
              <label>Search stations<input type="search" maxLength={120} value={search} onChange={e => setSearch(e.target.value)} placeholder="Station code or name" /></label>
              <label>Station status<select value={stationFilter} onChange={e => setStationFilter(e.target.value)}><option value="all">All stations</option><option value="online">Online</option><option value="offline">Offline</option><option value="revoked">Revoked</option></select></label>
              <a className="action-pill-link" href="#production">Open connection help</a>
            </div>
            <div className="stations-list">
              {!shownStations.length && <p className="empty">{stations.length ? "No stations match these filters." : "No stations registered. Open the production console to register this PC and pair a phone."}</p>}
              {shownStations.map(station => (
                <div className={"station-card-row " + (station.online ? "is-online" : "is-offline")} key={station.id}>
                  <div className="station-card-main">
                    <div className="station-icon-avatar" aria-hidden="true">
                      <span>🖥️</span>
                      <span className={"station-dot-badge " + (station.status === "REVOKED" ? "is-bad" : station.online ? "is-good" : "is-neutral")}></span>
                    </div>
                    <div className="station-card-info">
                      <div className="station-card-title-row">
                        <code>{station.stationCode}</code>
                        <strong className="station-title-name">{station.name}</strong>
                        {station.status === "REVOKED" ? (
                          <span className="table-status-pill is-bad">
                            <span className="status-dot"></span>Revoked
                          </span>
                        ) : station.online ? (
                          <span className="table-status-pill is-good">
                            <span className="status-dot"></span>Online now
                          </span>
                        ) : (
                          <span className="table-status-pill is-neutral">
                            <span className="status-dot"></span>Offline
                          </span>
                        )}
                      </div>
                      <div className="station-telemetry-row">
                        <small className="station-last-seen">Last seen {formatDate(station.lastSeenAt)}</small>
                      </div>
                      {station.currentJob ? (
                        <div className="station-job-badge">
                          <span className="job-status-kicker">
                            {station.currentJob.status === "RETRYABLE_FAILURE" ? "⚠️ Needs retry" : "⚡ Current job"}
                          </span>
                          <span className="job-desc">{station.currentJob.type.replaceAll("_", " ")}</span>
                          <span className="job-separator">·</span>
                          <a
                            href={workstationLink(station.currentJob.batchId, station.currentJob.cardId)}
                            target="_blank"
                            rel="noreferrer"
                            className="station-job-link"
                          >
                            <code>{station.currentJob.publicSlug}</code>
                            <span className="action-glyph">↗</span>
                          </a>
                        </div>
                      ) : (
                        <small className="station-idle-text">No active job</small>
                      )}
                    </div>
                  </div>
                  <div className="operation-actions station-card-actions">
                    {station.status === "ACTIVE" && (
                      <button className="danger-link button-station-revoke" disabled={busy} onClick={() => void revokeStation(station)}>
                        Revoke
                      </button>
                    )}
                    {station.unfinishedJobs > 0 && <button className="quiet button-station-recover" disabled={busy} onClick={() => void recoverStation(station)}>
                      Revoke & recover {station.unfinishedJobs} jobs
                    </button>}
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : null}
        {view === "audit" && sectionReady ? (
          <DataPanel
            title="Audit history"
            columns={["Action", "Target", "Identifier", "Time"]}
            rows={audits.map((audit) => [
              <AuditActionBadge key={audit.id} action={audit.action} />,
              <span key="target" className="audit-target-badge">{audit.targetType.replaceAll("_", " ")}</span>,
              <code key="id" className="audit-id-badge">{audit.targetId.slice(0, 12)}</code>,
              <div key="time" className="audit-time-cell">
                <span className="audit-timestamp">{formatDate(audit.createdAt)}</span>
              </div>
            ])}
          />
        ) : null}
        {view === "production" ? (
          <section className="production-hub">
            <article className="panel connected-production-head">
              <div className="connected-head-content">
                <span className="eyebrow">PRODUCTION CONSOLE</span>
                <h2>Generate → print → NFC → QC</h2>
                <p>Manage stock and batch progress here. Use the workstation console and paired phone to generate QR files, write NFC tags and verify printed cards.</p>
              </div>
              <a href={PRODUCTION_URL} target="_blank" rel="noreferrer" className="action-pill-link">Open production console ↗</a>
            </article>
            {embedProduction ? (
              <div className="embedded-console-wrap">
                <iframe className="production-frame" src={PRODUCTION_URL} title="Connected Oneinfo production console" />
                <p className="hardware-note">
                  <span className="note-badge">SECURE HARDWARE LINK</span>
                  Use the console's registered station and pair your phone there. Operator credentials stay in the console; no access tokens are sent in links.
                </p>
              </div>
            ) : (
              <article className="panel workstation-launch">
                <h2>Connect your production PC</h2>
                <ol className="production-setup-steps">
                  <li>Start Oneinfo on this PC using its Oneinfo launcher.</li>
                  <li>Open the production console and register the workstation if requested.</li>
                  <li>In Connection, scan the Wi-Fi pairing QR with the Android app. Keep the PC and phone on the same network.</li>
                </ol>
                <p>The console runs on this PC. If it cannot open, start Oneinfo and try the link above. Live updates appear in Admin while both apps are connected.</p>
              </article>
            )}
          </section>
        ) : null}
        {sectionReady && (view === "profiles" || view === "batches" || view === "audit") && (
          <nav className="list-pagination-bar" aria-label="List pages">
            <button className="pagination-button" disabled={listPage === 1} onClick={() => setListPage(page => page - 1)}>
              Previous page
            </button>
            <span className="pagination-indicator">Page {listPage}</span>
            <button className="pagination-button" disabled={!listMore[view]} onClick={() => setListPage(page => page + 1)}>
              Next page
            </button>
          </nav>
        )}
      </main>

      <footer className="status-bar" role="status" aria-live="polite"><span className={busy ? "working" : ""}></span>{busy ? "Working." : message}</footer>
      {editing ? <ProfileEditor token={token} value={editing} setValue={setEditing} onClose={() => { setEditing(null); setProfileError(""); }} onSave={() => void saveProfile()} busy={busy} error={profileError} /> : null}
    </div>
  );
}

function Metric({ label, value, detail, highlight = false, icon }: { label: string; value: number; detail: string; highlight?: boolean; icon?: string }) {
  return (
    <article className={`metric ${highlight ? "highlight" : ""}`}>
      <div className="metric-header">
        <span className="metric-label">{label}</span>
        {icon && <span className="metric-badge" aria-hidden="true">{icon}</span>}
      </div>
      <strong className="metric-value">{value.toLocaleString()}</strong>
      <div className="metric-footer">
        <small className="metric-detail">{detail}</small>
      </div>
    </article>
  );
}

function AuditActionBadge({ action }: { action: string }) {
  const norm = action.toUpperCase();
  let tone = "is-neutral";
  let glyph = "📝";

  if (norm.includes("AUTH") || norm.includes("LOGIN") || norm.includes("PASSWORD")) {
    tone = "is-auth";
    glyph = "🔐";
  } else if (norm.includes("PAYMENT") || norm.includes("VERIFIED") || norm.includes("DELIVERED") || norm.includes("ORDER")) {
    tone = "is-order";
    glyph = "💳";
  } else if (norm.includes("CARD") || norm.includes("NFC") || norm.includes("QC") || norm.includes("BATCH")) {
    tone = "is-hardware";
    glyph = "🏷️";
  } else if (norm.includes("REVOKE") || norm.includes("FAIL") || norm.includes("DISABLE") || norm.includes("DELETE")) {
    tone = "is-security";
    glyph = "🛡️";
  }

  return (
    <div className="audit-action-cell">
      <span className={"audit-action-pill " + tone}>
        <span className="audit-glyph" aria-hidden="true">{glyph}</span>
        {action.replaceAll("_", " ")}
      </span>
    </div>
  );
}

function BatchProgress({ current, total, label }: { current: number; total: number; label: string }) {
  const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
  const isDone = current === total && total > 0;
  const isNone = current === 0;
  const toneClass = isDone ? "is-complete" : isNone ? "is-zero" : "is-progress";

  return (
    <div className={"batch-progress-cell " + toneClass} title={label + ": " + current + "/" + total + " (" + percent + "%)"}>
      <div className="batch-progress-bar">
        <div className="batch-progress-fill" style={{ width: percent + "%" }}></div>
      </div>
      <span className="batch-progress-count">
        <strong>{current}</strong>
        <span className="batch-progress-divider">/</span>
        <span className="batch-progress-total">{total}</span>
      </span>
    </div>
  );
}

function StatusBadge({ value }: { value: string }) {
  const norm = value.toUpperCase();
  let tone = "is-neutral";
  if (["PASSED", "GENERATED", "WRITTEN", "ACTIVE", "ACTIVATED", "READY", "ONLINE", "PUBLISHED", "SALEABLE", "COMPLETED"].includes(norm)) tone = "is-good";
  else if (["RESERVED", "PENDING", "UNWRITTEN", "BLANK", "NOT_READY", "DRAFT", "IN_PRODUCTION"].includes(norm)) tone = "is-warn";
  else if (["FAILED", "RETRYABLE_FAILURE", "REVOKED", "REJECTED", "SUSPENDED"].includes(norm)) tone = "is-bad";

  return (
    <span className={"table-status-pill " + tone}>
      <span className="status-dot"></span>
      {value.replaceAll("_", " ")}
    </span>
  );
}

function Empty({ title, text, action, onAction }: { title: string; text: string; action: string; onAction: () => void }) {
  return <div className="empty-state"><span>◎</span><h2>{title}</h2><p>{text}</p><button onClick={onAction}>{action}</button></div>;
}

function DataPanel({ title, columns, rows, emptyText = "No records yet" }: { title: string; columns: string[]; rows: ReactNode[][]; emptyText?: string }) {
  return <section className="panel table-panel"><div className="panel-head"><div><p className="eyebrow">SYSTEM RECORDS</p><h2>{title}</h2></div><span>{rows.length} record{rows.length === 1 ? "" : "s"}</span></div><div className="data-table" role="region" aria-label={title} tabIndex={0}><table aria-label={title}><thead><tr>{columns.map(column => <th scope="col" key={column}>{column}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody></table></div>{rows.length === 0 ? <p className="empty">{emptyText}</p> : null}</section>;
}

function ProfileEditor({ token, value, setValue, onClose, onSave, busy, error }: {
  token: string;
  value: ProfileDraft & { id?: string };
  setValue: Dispatch<SetStateAction<(ProfileDraft & { id?: string }) | null>>;
  onClose: () => void;
  onSave: () => void;
  busy: boolean;
  error: string;
}) {
  const [photoBusy, setPhotoBusy] = useState(false);
  const [coverBusy, setCoverBusy] = useState(false);
  const [previewOnMobile, setPreviewOnMobile] = useState(false);
  const [showWebsiteRow, setShowWebsiteRow] = useState(() => Boolean(value.website.trim()));
  const mediaBusy = photoBusy || coverBusy;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement as HTMLElement | null;
    element?.showModal();
    return () => { element?.close(); opener?.focus(); };
  }, []);
  const update = <K extends keyof ProfileDraft>(field: K, next: ProfileDraft[K]) =>
    setValue(current => current ? { ...current, [field]: next } : null);
  const updateMode = (fields: NonNullable<ProfileDraft["modeContent"]>) =>
    setValue(current => current ? { ...current, modeContent: { ...current.modeContent, ...fields } } : null);
  const sections = value.modeContent?.aboutSections ?? [];
  const updateSection = (index: number, fields: Partial<(typeof sections)[number]>) =>
    updateMode({ aboutSections: sections.map((section, i) => i === index ? { ...section, ...fields } : section) });
  const updateLink = (index: number, fields: Partial<ProfileLink>) =>
    update("links", value.links.map((link, i) => i === index ? { ...link, ...fields } : link));
  const samePhone = value.modeContent?.whatsappSameAsPhone !== false && (!value.modeContent?.whatsapp || value.modeContent.whatsapp === value.phone);
  const themeName = PROFILE_THEMES.find(theme => theme.id === value.theme)?.name;
  const preview = {
    profile: {
      ...value,
      displayName: value.displayName.trim() || "Client name",
      website: HttpUrlSchema.safeParse(value.website.trim()).data ?? "",
    },
    links: value.links.filter(link => link.active && link.label.trim() && HttpUrlSchema.safeParse(link.url.trim()).success),
  };

  return (
    <dialog ref={dialog} className="editor-panel admin-profile-studio" aria-label="Client profile editor" onCancel={event => {
      event.preventDefault();
      if (!busy && !mediaBusy) onClose();
    }}>
      <header>
        <div><p className="eyebrow">Client profiles</p><h2>{value.id ? "Edit profile" : "New client profile"}</h2></div>
        <div className="admin-studio-header-actions">
          <button type="button" className="admin-studio-preview-toggle" aria-pressed={previewOnMobile} aria-controls="admin-studio-preview" onClick={() => {
            setPreviewOnMobile(previous => !previous);
            dialog.current?.scrollTo(0, 0);
          }}>{previewOnMobile ? "Back to edit" : "Preview"}</button>
          <button type="button" disabled={busy || mediaBusy} aria-label="Close profile editor" onClick={onClose}>×</button>
        </div>
      </header>
      <div className={`editor-layout${previewOnMobile ? " is-preview" : ""}`}>
        <form className="admin-studio-form" onSubmit={event => { event.preventDefault(); if (!mediaBusy) onSave(); }}>
          <fieldset className="studio-card">
            <legend>Public profile</legend>
            <div className="studio-media-block">
              <span className="studio-media-label">Cover photo</span>
              <CoverPhotoEditor value={value.modeContent?.coverUrl} theme={value.theme} token={token} operator onChange={coverUrl => updateMode({ coverUrl })} onBusy={setCoverBusy} />
            </div>
            <ProfilePhoto value={value.avatarUrl} name={value.displayName} token={token} operator onChange={url => update("avatarUrl", url)} onBusy={setPhotoBusy} />
            <div className="studio-form-grid">
              <label>Display name<input autoComplete="off" required minLength={2} maxLength={120} value={value.displayName} onChange={event => update("displayName", event.target.value)} /></label>
              <label>Headline / profession<input maxLength={160} value={value.headline} onChange={event => update("headline", event.target.value)} /></label>
              <label className="studio-col-span-2">Company<input maxLength={120} value={value.company} onChange={event => update("company", event.target.value)} /></label>
              {!value.id && <label>Public slug<input required maxLength={64} value={value.publicSlug} onChange={event => update("publicSlug", event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))} /></label>}
            </div>
          </fieldset>

          <fieldset className="studio-card">
            <legend>Contact details</legend>
            <div className="studio-form-grid">
              <label>Public email<input type="email" value={value.email} onChange={event => update("email", event.target.value)} /></label>
              <label>Public phone<input type="tel" maxLength={40} value={value.phone} onChange={event => update("phone", event.target.value)} /></label>
              <div className="studio-field-group studio-whatsapp-field studio-col-span-2">
                <div className="studio-field-label-row">
                  <label htmlFor="admin-studio-whatsapp"><WhatsAppIcon size={14} /> WhatsApp number</label>
                  <label className="admin-studio-check">
                    <input type="checkbox" checked={samePhone} onChange={event => updateMode(event.target.checked ? { whatsappSameAsPhone: true, whatsapp: "" } : { whatsappSameAsPhone: false })} /> Same as phone
                  </label>
                </div>
                <input id="admin-studio-whatsapp" type="tel" maxLength={40} disabled={samePhone} value={samePhone ? value.phone : value.modeContent?.whatsapp ?? ""} onChange={event => updateMode({ whatsapp: event.target.value })} />
              </div>
              <label>Address<input maxLength={300} value={value.modeContent?.address ?? ""} onChange={event => updateMode({ address: event.target.value })} /></label>
              <label>Map link<input type="url" maxLength={500} value={value.modeContent?.mapUrl ?? ""} onChange={event => updateMode({ mapUrl: event.target.value })} /></label>
            </div>
          </fieldset>

          <fieldset className="studio-card admin-studio-about">
            <legend>About</legend>
            <label>Bio<textarea rows={4} maxLength={PROFILE_BIO_MAX_LENGTH} value={value.bio} onChange={event => update("bio", event.target.value)} /></label>
            {sections.map((section, index) => (
              <div className="studio-about-section" role="group" aria-label={`About section ${index + 1}`} key={index}>
                <div className="studio-about-section-header">
                  <strong>Section {index + 1}</strong>
                  <button type="button" className="studio-btn-remove" onClick={() => updateMode({ aboutSections: sections.filter((_, i) => i !== index) })}>Remove section</button>
                </div>
                <label>Heading<input maxLength={PROFILE_ABOUT_HEADING_MAX_LENGTH} value={section.heading} onChange={event => updateSection(index, { heading: event.target.value })} /></label>
                <label>Section text<textarea rows={3} maxLength={PROFILE_BIO_MAX_LENGTH} value={section.body} onChange={event => updateSection(index, { body: event.target.value })} /></label>
              </div>
            ))}
            <button type="button" className="studio-btn-add" disabled={sections.length >= PROFILE_ABOUT_MAX_SECTIONS} onClick={() => updateMode({ aboutSections: [...sections, { heading: "", body: "" }] })}>+ Add section</button>
          </fieldset>

          <fieldset className="studio-card admin-studio-links">
            <legend>Social &amp; other links</legend>
            {showWebsiteRow && (
              <div className="admin-studio-link" role="group" aria-label="Saved website">
                <label>Label<input aria-label="Website label" maxLength={60} value={value.modeContent?.websiteLabel ?? ""} onChange={event => updateMode({ websiteLabel: event.target.value })} /></label>
                <label>URL<input aria-label="Website URL" type="url" maxLength={500} value={value.website} onChange={event => update("website", event.target.value)} /></label>
                <button className="studio-btn-remove" type="button" aria-label="Remove website" onClick={() => {
                  setShowWebsiteRow(false);
                  setValue(current => current ? { ...current, website: "", modeContent: { ...current.modeContent, websiteLabel: "" } } : null);
                }}>×</button>
              </div>
            )}
            {value.links.map((link, index) => (
              <div className="admin-studio-link" key={link.id ?? index}>
                <label>Label<input required={Boolean(link.url.trim())} aria-label={`Link ${index + 1} label`} maxLength={40} value={link.label} onChange={event => updateLink(index, { label: event.target.value })} /></label>
                <label>URL<input required={Boolean(link.label.trim())} type="url" aria-label={`Link ${index + 1} URL`} maxLength={500} value={link.url} onChange={event => updateLink(index, { url: event.target.value })} /></label>
                <button className="studio-btn-remove" type="button" aria-label={`Remove link ${index + 1}`} onClick={() => update("links", value.links.filter((_, i) => i !== index))}>×</button>
              </div>
            ))}
            <button type="button" className="studio-btn-add" disabled={value.links.length >= 12} onClick={() => update("links", [...value.links, { label: "", url: "", sortOrder: value.links.length, active: true }])}>+ Add link</button>
          </fieldset>

          <fieldset className="studio-card">
            <legend>Card settings</legend>
            <label>Theme<select value={value.theme} onChange={event => update("theme", event.target.value as ProfileTheme)}>
              {PROFILE_THEMES.map(theme => <option key={theme.id} value={theme.id}>{theme.name}</option>)}
            </select></label>
          </fieldset>

          <div className="admin-studio-save">
            {error && <p role="alert" className="profile-save-error">{error}</p>}
            <button className="studio-save-button" disabled={busy || mediaBusy} type="submit">{mediaBusy ? "Uploading…" : busy ? "Saving…" : "Save profile"}</button>
          </div>
        </form>
        <aside id="admin-studio-preview" className="admin-studio-preview" aria-label="Live profile preview">
          <div className="studio-preview-header"><h3>Live preview</h3><span className="studio-theme-indicator">{themeName}</span></div>
          <div className="studio-card-preview-wrap" tabIndex={0} aria-label="Scrollable profile preview">
            <div inert><ProfileView data={preview} /></div>
          </div>
        </aside>
      </div>
    </dialog>
  );
}
