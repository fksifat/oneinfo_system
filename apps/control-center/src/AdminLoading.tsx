export function AdminLoading({ label }: { label: string }) {
  return <div className="admin-loading" role="status">
    <span className="admin-loading-track" aria-hidden="true" />
    <span>{label}</span>
  </div>;
}
