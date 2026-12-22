// NOTHING in this file may be reported by `view-timer-sets-state`.
import { makeAutoObservable } from "mobx"
import { useCallback, useEffect, useReducer, useState } from "react"
import { setTheme } from "./theme"

// The fix: time is an observable, and the model owns its timer.
export class ClockModel {
  now = Date.now()
  private timer: ReturnType<typeof setInterval> | undefined

  constructor() {
    makeAutoObservable(this)
  }

  setNow(now: number): void {
    this.now = now
  }

  start(): void {
    this.timer = setInterval(() => this.setNow(Date.now()), 1000)
  }

  stop(): void {
    clearInterval(this.timer)
  }
}

// `store.setX()` is an action, not a React setter, even when the hook has a
// useState and a setter of the same name.
export function usePlayback(store: PlayerStore) {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const id = setInterval(() => store.setFrame(store.frame + 1), 1000)
    return () => clearInterval(id)
  }, [store])
  return { frame, setFrame }
}

// A `set…` function that does not come from useState.
export function useThemeLater(): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const id = setTimeout(() => setTheme("dark"), 1000)
    return () => clearTimeout(id)
  }, [])
  useEffect(() => setOpen(true), [])
  return open
}

// Reading the state value in a timer is not setting it.
export function useReport(send: (n: number) => void) {
  const [count, setCount] = useState(0)
  useEffect(() => {
    const id = setTimeout(() => send(count), 1000)
    return () => clearTimeout(id)
  }, [count, send])
  return setCount
}

// Setters called outside any timer, next to a timer that sets nothing.
export function useFocusLater(input: HTMLInputElement) {
  const [value, setValue] = useState("")
  const change = useCallback((next: string) => {
    setValue(next)
    setTimeout(() => input.focus(), 0)
  }, [input])
  return { value, change }
}

// A setter of ANOTHER hook in this file: `setValue` here is a parameter.
export function useDelayedCall(setValue: (v: string) => void) {
  useEffect(() => {
    const id = setTimeout(() => setValue("x"), 100)
    return () => clearTimeout(id)
  }, [setValue])
}

// A named callback that sets nothing, next to one that does but runs on click.
export function useNamed(ping: () => void) {
  const [open, setOpen] = useState(false)
  const beat = () => ping()
  const toggle = () => setOpen((v) => !v)
  useEffect(() => {
    const id = setInterval(beat, 1000)
    return () => clearInterval(id)
  })
  return { open, toggle }
}

// A useReducer dispatch is out of the rule's scope.
export function useDispatchLater() {
  const [state, dispatch] = useReducer(reducer, initial)
  useEffect(() => {
    const id = setTimeout(() => dispatch({ kind: "late" }), 100)
    return () => clearTimeout(id)
  }, [])
  return state
}

// A one-off that belongs to one leaf, with the reason written down.
export function useCopied(): [boolean, () => void] {
  const [copied, setCopied] = useState(false)
  const show = () => {
    setCopied(true)
    // ast-grep-ignore: view-timer-sets-state-ts, view-timer-sets-state -- "Copied" label of one button, no model behind it
    setTimeout(() => setCopied(false), 1500)
  }
  return [copied, show]
}

// The fix in a view: it reads the model's observable time.
export const Clock = observer(({ clock }: { clock: ClockModel }) => <time>{clock.now}</time>)

// The setter belongs to a sibling component.
export const Left = () => {
  const [on, setOn] = useState(false)
  return <Switch on={on} onChange={setOn} />
}
export const Right = ({ setOn }: { setOn: (on: boolean) => void }) => {
  const later = () => setTimeout(() => setOn(true), 100)
  return <button type="button" onClick={later}>on</button>
}
