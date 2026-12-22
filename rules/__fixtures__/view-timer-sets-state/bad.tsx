// Every timer call marked HIT MUST be reported by `view-timer-sets-state`:
// its callback sets React state declared with useState in the same hook.
import * as React from "react"
import { useCallback, useEffect, useRef, useState } from "react"

// The canonical clock.
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000) // HIT
    return () => clearInterval(id)
  }, [])
  return now
}

// Two states, and other calls come before the setter: the rule has to try every
// name in the callback against every useState, not only the first of each.
export function usePlayback(player: Player) {
  const [open, setOpen] = useState(false)
  const [frame, setFrame] = useState<number>(0)
  const raf = useRef(0)
  useEffect(() => {
    raf.current = window.requestAnimationFrame(() => { // HIT
      player.sync()
      player.setVolume(1)
      setFrame(player.frame)
    })
    return () => cancelAnimationFrame(raf.current)
  }, [player])
  return { open, setOpen, frame }
}

// The setter itself is the callback, and it is not named `set…`.
export function useExpiry(ms: number): boolean {
  const [expired, expire] = React.useState(false)
  useEffect(() => {
    const id = globalThis.setTimeout(expire, ms, true) // HIT
    return () => clearTimeout(id)
  }, [ms])
  return expired
}

// The setter is handed on from inside the callback.
export function usePolled(load: () => Promise<number>): number | undefined {
  const [value, setValue] = useState<number | undefined>()
  useEffect(() => {
    const id = setInterval(function poll() { // HIT
      void load().then(setValue)
    }, 5000)
    return () => clearInterval(id)
  }, [load])
  return value
}

// A named callback, declared inside the effect: the usual animation loop. Both
// the call that starts the loop and the one that keeps it going are timers.
export function useProgress(start: number): number {
  const [progress, setProgress] = useState(0)
  useEffect(() => {
    let id = 0
    const tick = () => {
      setProgress(performance.now() - start)
      id = requestAnimationFrame(tick) // HIT
    }
    id = requestAnimationFrame(tick) // HIT
    return () => cancelAnimationFrame(id)
  }, [start])
  return progress
}

// A named callback in the hook body: a declaration, and one in useCallback.
export function useBlink(): boolean {
  const [on, setOn] = useState(true)
  const [count, setCount] = useState(0)
  function blink() {
    setOn((v) => !v)
  }
  const bump = useCallback(() => setCount((n) => n + 1), [])
  useEffect(() => {
    const a = setInterval(blink, 500) // HIT
    const b = setInterval(bump, 500) // HIT
    return () => {
      clearInterval(a)
      clearInterval(b)
    }
  }, [bump])
  return on && count > 0
}

// Nested timers are one defect: only the call whose own callback sets state.
export function useLateFlag(): boolean {
  const [late, setLate] = useState(false)
  useEffect(() => {
    setTimeout(() => {
      setTimeout(() => setLate(true), 100) // HIT
    }, 100)
  }, [])
  return late
}

// A component, with the timer in an event handler.
export const Toast = ({ text }: { text: string }) => {
  const [shown, setShown] = useState(false)
  return (
    <button
      type="button"
      onClick={() => {
        setShown(true)
        setTimeout(() => setShown(false), 3000) // HIT
      }}
    >
      {match(shown).with(true, () => text).with(false, () => null).exhaustive()}
    </button>
  )
}
