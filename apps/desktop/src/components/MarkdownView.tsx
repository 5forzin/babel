import { BookmarkPlus, Check, Copy } from "lucide-react";
import React, { useMemo, useState } from "react";
import { parseInlineTokens, parseMarkdownBlocks, type TableAlign } from "../lib/markdown";

function InlineText({ text }: { text: string }) {
  const tokens = useMemo(() => parseInlineTokens(text), [text]);
  return (
    <>
      {tokens.map((tok, i) => {
        switch (tok.type) {
          case "code":
            return (
              <code key={i} className="rounded-tiny bg-surface-2 px-1 py-[2px] text-[12px] font-medium text-ink-1">
                {tok.value}
              </code>
            );
          case "strong":
            return (
              <strong key={i} className="font-medium text-ink-1">
                {tok.value}
              </strong>
            );
          case "em":
            return (
              <em key={i} className="italic text-ink-2">
                {tok.value}
              </em>
            );
          case "link":
            return (
              <a
                key={i}
                href={tok.href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-ink-1 underline decoration-strong underline-offset-4 hover:decoration-ink-1"
              >
                {tok.label}
              </a>
            );
          default:
            return <React.Fragment key={i}>{tok.value}</React.Fragment>;
        }
      })}
    </>
  );
}

function CodeBlock({
  lang,
  code,
  onSaveToLibrary
}: {
  lang: string;
  code: string;
  onSaveToLibrary?: (lang: string, code: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const handleSave = () => {
    onSaveToLibrary?.(lang || "tsx", code);
    setSaved(true);
    window.setTimeout(() => setSaved(false), 2000);
  };

  const isDiff = lang.toLowerCase() === "diff";

  return (
    <div className="my-4 overflow-hidden rounded-card border border-hairline bg-canvas">
      <div className="flex h-9 items-center justify-between border-b border-hairline pl-4 pr-2">
        <span className="text-[12px] leading-none text-ink-3">{lang || "code"}</span>
        <div className="flex items-center gap-1">
          {onSaveToLibrary && !isDiff && code.trim().length > 16 && (
            <button
              type="button"
              onClick={handleSave}
              title="Save snippet/component into Babel Living Library"
              className="flex h-7 items-center gap-1 rounded-ctl px-2 text-[12px] leading-none text-ink-2 transition-colors hover:bg-hover hover:text-ink-1"
            >
              {saved ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-success" strokeWidth={1.8} />
              ) : (
                <BookmarkPlus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
              )}
              <span>{saved ? "Saved" : "Save to Library"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="flex h-7 items-center gap-1 rounded-ctl px-2 text-[12px] leading-none text-ink-2 transition-colors hover:bg-hover hover:text-ink-1"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 shrink-0 text-success" strokeWidth={1.8} />
            ) : (
              <Copy className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
            )}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>
      <pre className="overflow-x-auto p-4 text-[13px] leading-[20px] text-ink-1 tabular-nums">
        {isDiff ? (
          code.split("\n").map((line, idx) => {
            const cls =
              line.startsWith("+") && !line.startsWith("+++")
                ? "diff-add"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "diff-del"
                  : line.startsWith("@@")
                    ? "text-accent"
                    : "text-ink-2";
            return (
              <div key={idx} className={`-mx-4 px-4 ${cls}`}>
                {line || " "}
              </div>
            );
          })
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </div>
  );
}

export const MarkdownView = React.memo(function MarkdownView({
  content,
  className = "",
  onSaveToLibrary
}: {
  content: string;
  className?: string;
  onSaveToLibrary?: (lang: string, code: string) => void;
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content]);

  return (
    <div className={`space-y-3 text-[14px] leading-[24px] text-ink-1 ${className}`}>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            const sizes = {
              1: "mt-6 text-[20px] font-medium leading-[28px] tracking-[-0.015em] text-ink-1",
              2: "mt-5 text-[16px] font-medium leading-[24px] tracking-[-0.01em] text-ink-1",
              3: "mt-4 text-[14px] font-medium leading-[20px] text-ink-1"
            };
            return (
              <div key={idx} className={sizes[block.level]}>
                <InlineText text={block.text} />
              </div>
            );
          }
          case "code":
            return <CodeBlock key={idx} lang={block.lang} code={block.code} onSaveToLibrary={onSaveToLibrary} />;
          case "table": {
            const alignClass = (align: TableAlign) =>
              align === "right" ? "text-right" : align === "center" ? "text-center" : "text-left";
            return (
              <div key={idx} className="my-4 overflow-x-auto rounded-card border border-hairline bg-canvas/40">
                <table className="w-full border-collapse text-[13px] leading-[20px] tabular-nums">
                  <thead>
                    <tr className="border-b border-hairline bg-surface-2/60">
                      {block.headers.map((header, colIdx) => (
                        <th key={colIdx} className={`px-4 py-2 font-medium text-ink-1 ${alignClass(block.alignments[colIdx] ?? "left")}`}>
                          <InlineText text={header} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {block.rows.map((row, rowIdx) => (
                      <tr key={rowIdx} className="hover:bg-hover/60">
                        {row.map((cell, colIdx) => (
                          <td key={colIdx} className={`px-4 py-2 align-top text-ink-2 ${alignClass(block.alignments[colIdx] ?? "left")}`}>
                            <InlineText text={cell} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }
          case "blockquote":
            return (
              <blockquote key={idx} className="border-l-2 border-strong pl-4 text-[14px] leading-[24px] text-ink-2">
                <InlineText text={block.text} />
              </blockquote>
            );
          case "hr":
            return <hr key={idx} className="my-4 border-t border-hairline" />;
          case "list": {
            const Tag = block.ordered ? "ol" : "ul";
            return (
              <Tag key={idx} className={`space-y-2 pl-5 text-ink-1 ${block.ordered ? "list-decimal" : "list-disc"} marker:text-ink-3`}>
                {block.items.map((item, j) => (
                  <li key={j} className="pl-1">
                    <InlineText text={item} />
                  </li>
                ))}
              </Tag>
            );
          }
          default:
            return (
              <p key={idx} className="whitespace-pre-wrap break-words text-ink-1">
                <InlineText text={block.text} />
              </p>
            );
        }
      })}
    </div>
  );
});
