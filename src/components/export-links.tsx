import { Download } from "lucide-react";

export function ExportLinks({ type, query }: { type: "transactions" | "dashboard" | "net-worth"; query?: string | URLSearchParams }) {
  return <div className="export-links" role="group" aria-label="Export data">
    {(["csv", "json"] as const).map(format => {
      const params = new URLSearchParams(query);
      params.set("type", type);
      params.set("format", format);
      return <a key={format} className="button" href={`/api/export?${params}`} download><Download size={14} />Export {format.toUpperCase()}</a>;
    })}
  </div>;
}
