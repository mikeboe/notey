import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { splitFrontmatter } from "@/lib/frontmatter";
import { imageDataUrl } from "@/lib/attachments";
import { followLink } from "@/lib/openTarget";
import { useApp } from "@/lib/store";
import { FrontmatterCard } from "./FrontmatterCard";

/** Image with a vault-relative `src`, loaded as a data URL. */
function VaultImage({ path, src, alt }: { path: string; src: string; alt?: string }) {
  const root = useApp((s) => s.root)!;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    void imageDataUrl(root, path, src).then(setUrl);
  }, [root, path, src]);
  if (!url) return <span className="text-sm text-muted-foreground italic">🖼 {alt || src}</span>;
  return <img src={url} alt={alt} />;
}

export function Preview({ path, text }: { path: string; text: string }) {
  const { body, data } = splitFrontmatter(text);

  return (
    <div className="h-full overflow-auto">
      <article className="prose mx-auto max-w-[780px] px-8 py-6">
        {Object.keys(data).length > 0 && <FrontmatterCard data={data} />}
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          // Keep relative URLs (incl. "Pasted%20image ….png") untouched; we resolve them ourselves.
          urlTransform={(url) => url}
          components={{
            table: ({ children }) => (
              <div className="md-table">
                <table>{children}</table>
              </div>
            ),
            img: ({ src, alt }) => (typeof src === "string" ? <VaultImage path={path} src={src} alt={alt} /> : null),
            a: ({ href, children }) => (
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  if (href) void followLink(path, href);
                }}
              >
                {children}
              </a>
            ),
          }}
        >
          {body}
        </ReactMarkdown>
      </article>
    </div>
  );
}
