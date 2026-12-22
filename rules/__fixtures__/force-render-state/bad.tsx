// Every declaration marked HIT MUST be reported by `force-render-state`.
import * as React from "react"
import { useReducer, useState } from "react"

export function useTick(player: Player) {
  const [, setTick] = useState(0) // HIT
  player.onChange(() => setTick((n) => n + 1))
}

export function useTypedTick() {
  const [, rerender] = useState<object>({}) // HIT
  return () => rerender({})
}

export function useNamespaceTick() {
  const [, rerender] = React.useState(0) // HIT
  return rerender
}

export function useForceUpdate() {
  const [, forceUpdate] = useReducer((n: number) => n + 1, 0) // HIT
  return forceUpdate
}

export function useNamespaceForceUpdate() {
  const [ , forceUpdate] = React.useReducer((n: number) => n + 1, 0) // HIT
  return forceUpdate
}

export const Meter = ({ player }: { player: Player }) => {
  const [, setTick] = useState(0) // HIT
  return <button type="button" onClick={() => setTick((n) => n + 1)}>{player.level}</button>
}
