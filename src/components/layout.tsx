import { Animate } from "react-simple-animate"
import { getEditLink } from "./logic/getEditLink"
import Nav from "./Nav"
import { useEffect, useState, ReactNode } from "react"
import { useRouter } from "next/router"
import styles from "./PageActions.module.css"

const Layout = ({ children }: { children: ReactNode }) => {
  const router = useRouter()

  const [show, setShow] = useState(false)

  const scrollHandler = () => {
    if (window.scrollY > 75) {
      setShow(true)
    } else {
      setShow(false)
    }
  }
  const pathname =
    router.pathname === "/404" ? "/404" : router.asPath.split(/[?#]/)[0]
  const editLink = getEditLink(pathname)
  // The wrapper remounts (and replays the slide-up) whenever its key changes.
  // Pages inside one section share a key, so the animation plays only when
  // the user lands on that section, not on every navigation within it.
  const transitionKey = pathname.startsWith("/docs/")
    ? "docs"
    : pathname === "/advanced-usage" || pathname.startsWith("/advanced-usage/")
      ? "advanced-usage"
      : pathname

  useEffect(() => {
    window.addEventListener("scroll", scrollHandler, { passive: true })
    return () => {
      window.removeEventListener("scroll", scrollHandler)
    }
  }, [])

  return (
    <>
      <a className="skip-main" href="#main">
        Skip to content
      </a>
      <div
        role="note"
        style={{
          background: "linear-gradient(90deg, #191d3a 0%, #2a183b 100%)",
          color: "#f1f5f9",
          fontSize: "13px",
          padding: "8px 16px",
          textAlign: "center",
          borderBottom: "1px solid rgba(236, 89, 144, 0.35)",
        }}
      >
        Unofficial <strong>React Hook Form v8</strong> docs mirror adapted for{" "}
        <a
          href="https://github.com/everything-dies/paso-inferior"
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: "#ff7ab3", fontWeight: 600 }}
        >
          @everything-dies/paso-inferior
        </a>{" "}
        (zero-runtime compile-time macros).{" "}
        <a
          href="https://everything-dies.github.io/paso-inferior/"
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: "#93c5fd", marginLeft: 8 }}
        >
          Side-by-side Playground ↗
        </a>{" "}
        ·{" "}
        <a
          href="https://react-hook-form.com"
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: "#cbd5e1" }}
        >
          Official RHF Docs ↗
        </a>
      </div>
      <Nav />
      <div
        key={transitionKey}
        className={pathname.startsWith("/docs/") ? "" : "pageTransition"}
      >
        {children}
      </div>
      <Animate
        play={show}
        start={{ opacity: 0, visibility: "hidden" }}
        end={{ opacity: 1, visibility: "visible" }}
      >
        <div className={styles.actions}>
          {editLink && (
            <a
              target="_blank"
              rel="noopener noreferrer"
              className={styles.action}
              aria-label="Edit this page on GitHub"
              title="Edit this page on GitHub"
              href={editLink}
            >
              <svg viewBox="0 0 24 24" aria-hidden>
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
              </svg>
            </a>
          )}
          <button
            className={styles.action}
            aria-label="Scroll back to top"
            title="Back to top"
            onClick={() => {
              window.scrollTo({
                top: 0,
                left: 0,
                behavior: "smooth",
              })
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden>
              <path d="M12 19V5" />
              <path d="M5 12l7-7 7 7" />
            </svg>
          </button>
        </div>
      </Animate>
    </>
  )
}

export default Layout
