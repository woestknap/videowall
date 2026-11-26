import { useState } from 'react'
import type { WallLayoutMode } from '../lib/virtualWallGeometry'

export function WallLayoutSetup({ onSave }: {
  onSave: (mode: WallLayoutMode, pixelsPerMm: number) => Promise<string | null>
}) {
  const [mode, setMode] = useState<WallLayoutMode | ''>('')
  const [pixelsPerMm, setPixelsPerMm] = useState(1)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function save() {
    if (!mode || saving) return
    setSaving(true)
    setError('')
    try {
      setError(await onSave(mode, pixelsPerMm) ?? '')
    } catch {
      setError('Could not save the wall layout mode. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  return <div className="physical-wall-editor">
    <p>Choose a layout mode to enable virtual-pixel scenes for this wall.</p>
    <label className="sm-field">Layout mode<select value={mode} disabled={saving} onChange={event => setMode(event.target.value as WallLayoutMode | '')}>
      <option value="">Choose a layout mode</option>
      <option value="resolution">Resolution-based (pixels)</option>
      <option value="physical">Physical measurements (millimetres)</option>
    </select></label>
    {mode === 'resolution' && <p>Use screen pixel dimensions and positions. Suitable for a wall of matching displays.</p>}
    {mode === 'physical' && <>
      <p>Use measured screen sizes and positions for mixed-size displays or precise bezel gaps. After choosing this mode, enter each screen’s millimetre measurements and save its physical layout.</p>
      <label className="sm-field">Virtual pixels per millimetre<input type="number" min="0.001" step="any" value={Number.isFinite(pixelsPerMm) ? pixelsPerMm : ''} disabled={saving} onChange={event => setPixelsPerMm(event.target.valueAsNumber)} /></label>
    </>}
    <div className="physical-wall-actions"><button className="sm-button" disabled={!mode || saving || (mode === 'physical' && (!Number.isFinite(pixelsPerMm) || pixelsPerMm <= 0))} onClick={() => void save()}>{saving ? 'Saving…' : 'Set wall layout mode'}</button></div>
    {error && <p role="alert">{error}</p>}
  </div>
}
