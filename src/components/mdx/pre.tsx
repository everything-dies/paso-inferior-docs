import type { DetailedHTMLProps, HTMLAttributes, ReactNode } from "react"
import { isValidElement, useRef, useState } from "react"
import ClipBoard from "../ClipBoard"
import styles from "../CodeArea.module.css"
import { toolbarSpace } from "../utils/toolbarSpace"
import { CodeSandBoxLink } from "../CodeSandbox"
import { PrismSyntaxHighlight } from "./code"
import compiledMap from "../../generated/paso-compiled.json"

function hashCode(input: string): string {
  const str = input.trim()
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ (c + i), 0x01000193)
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, "0") +
    (h2 >>> 0).toString(16).padStart(8, "0")
  )
}

export const Pre = (
  props: DetailedHTMLProps<HTMLAttributes<HTMLPreElement>, HTMLPreElement> & {
    copy?: boolean
    sandbox?: string
    expo?: boolean
  }
) => {
  const preRef = useRef<HTMLDivElement | null>(null)
  const [showCompiled, setShowCompiled] = useState(false)

  const className = isValidElement<{ className?: string }>(props.children)
    ? props.children.props.className || ""
    : ""
  const language = className.replace(/language-/gm, "")

  const code = isValidElement<{ children?: ReactNode }>(props.children)
    ? props.children.props.children
    : ""
  const rawCode = typeof code === "string" ? code.trim() : ""
  const lineCount = rawCode ? rawCode.split("\n").length : 0
  const canCopy = props.copy ?? (language === "bash" || lineCount > 3)
  const compiledCode = rawCode
    ? (compiledMap as Record<string, string>)[hashCode(rawCode)]
    : undefined

  const isJs = language === "javascript"

  return (
    <div
      style={{
        position: "relative",
      }}
    >
      <div className={styles.buttonWrapper}>
        {compiledCode && (
          <button
            type="button"
            className={styles.button}
            aria-pressed={showCompiled}
            onClick={() => setShowCompiled((v) => !v)}
            title="Toggle between @everything-dies/paso-inferior source and compiled pure RHF v8 output"
          >
            {showCompiled ? "Show paso-inferior" : "Compiled RHF v8"}
          </button>
        )}
        {canCopy && (
          <ClipBoard
            className={styles.button}
            getText={() =>
              showCompiled && compiledCode
                ? compiledCode
                : (preRef.current?.innerText ?? "")
            }
          />
        )}
        {props.sandbox && (
          <CodeSandBoxLink
            url={props.sandbox}
            isExpo={props.expo}
            isJS={isJs}
          />
        )}
      </div>
      <div
        ref={preRef}
        {...toolbarSpace({
          copy: (canCopy ? 1 : 0) + (compiledCode ? 1 : 0),
          sandbox: props.sandbox ? 1 : 0,
        })}
      >
        {showCompiled && compiledCode ? (
          <PrismSyntaxHighlight className={className || "language-tsx"}>
            {compiledCode}
          </PrismSyntaxHighlight>
        ) : (
          props.children
        )}
      </div>
    </div>
  )
}
