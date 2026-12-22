// NOTHING in this file may be reported by `force-render-state`.
import { useReducer, useState, useTransition } from "react"

// The state is read: ordinary local state.
export function useOpen() {
  const [open, setOpen] = useState(false)
  return { open, toggle: () => setOpen((v) => !v) }
}

export function useMachine() {
  const [state, dispatch] = useReducer(reducer, initial)
  return { state, dispatch }
}

// Only the value is taken: a lazily created constant.
export function useModel() {
  const [model] = useState(() => new PlayerModel())
  return model
}

// Other hooks and plain tuples whose first slot has no use here.
export function useNavigate() {
  const [, startTransition] = useTransition()
  const [, setParams] = useSearchParams()
  const [, extension] = "a.ts".split(".")
  return { startTransition, setParams, extension }
}

// An elided slot further in is not the state.
export function useTuple() {
  const [first, , third] = useState3()
  return [first, third]
}

// Handing an async error to the error boundary, with the reason written down.
export function useThrow() {
  // ast-grep-ignore: force-render-state-ts, force-render-state -- rethrows an async error into the error boundary
  const [, setError] = useState(undefined)
  return (e: Error) => setError(() => { throw e })
}

// The fix: the view reads an observable, so it re-renders when that changes.
export const Meter = observer(({ player }: { player: PlayerModel }) => <meter value={player.level} />)
