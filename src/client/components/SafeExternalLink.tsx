import type { ReactNode } from "react";
import { ExternalLink } from "lucide-react";

import { getSafeExternalUrl } from "./table/url";

/**
 * Link to an untrusted external URL. Only http(s) URLs become an `<a>`; anything
 * else (javascript:, data:, malformed) falls back to plain `label` text.
 * `children` replaces the default label + icon body for the link only.
 */
export function SafeExternalLink({
  url,
  label,
  className,
  title,
  children,
}: {
  url: string;
  label: string;
  className: string;
  title?: string;
  children?: ReactNode;
}) {
  const safeUrl = getSafeExternalUrl(url);
  if (!safeUrl) {
    return (
      <span className={className} title={title}>
        {label}
      </span>
    );
  }

  return (
    <a
      className={className}
      href={safeUrl}
      target="_blank"
      rel="noreferrer"
      title={title}
    >
      {children ?? (
        <>
          {label}
          <ExternalLink className="size-3 shrink-0" />
        </>
      )}
    </a>
  );
}
