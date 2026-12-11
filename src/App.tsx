import { useEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent } from 'react'
import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignStartHorizontal, AlignStartVertical,
  ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Check, ChevronDown, Circle, Code2, Copy, Download, Eye, FileCode2,
  Cloud, FolderOpen, Grid2X2, Image, Layers3, LogOut, Minus, Monitor, MoreHorizontal, PanelLeft, PanelRight, Plus, RefreshCw, Search, Settings2,
  Camera, Redo2, Save, Sparkles, Square, Type, Undo2, UserRound, Wifi, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import { generateCode, type CodeTarget } from './codegen'
import { displays, initialElements } from './displays'
import { parseDisplaySource, updateImportedSource } from './source-import'
import { autoScale, canvasToBlob, isElementVisible, renderFramed, renderSheet, screenStates } from './render'
import { changePassword, deleteCloudProject, getCloudProjects, getCurrentUser, getServerConfig, loadCloudProject, saveCloudProject, signIn, signOut, type AccountUser, type CloudProjectSummary } from './cloud'
import { OLED_ON_THRESHOLD, PAPER_INK_THRESHOLD } from './mono'
import type { CanvasElement, DisplayKind, DisplayPreset, Project } from './types'

const STORAGE_KEY = 'pixelforge-project-v1'
const STORAGE_BACKUP_KEY = 'pixelforge-project-v1-unreadable'
const HISTORY_LIMIT = 100
// Edits of the same field within this window (typing a name, dragging a slider) form one undo step.
const HISTORY_MERGE_MS = 800
const MIN_ZOOM = .25
const MAX_ZOOM = 4
const CUSTOM_DISPLAYS_KEY = 'pixelforge-custom-displays-v1'
const SOURCE_IMPORT_VERSION = 8
const displayKinds: DisplayKind[] = ['OLED', 'TFT', 'E-Paper', 'LED Matrix']
const categories: (DisplayKind | 'All')[] = ['All', 'OLED', 'TFT', 'E-Paper', 'LED Matrix']
const elementKinds: CanvasElement['kind'][] = ['text', 'rect', 'circle', 'line', 'image']
const clampZoom = (value: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(value.toFixed(2))))
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

// Only embedded raster/SVG data is allowed: remote URLs would leak requests to third parties
// from imported projects and taint the canvas used for PNG export.
function isSafeImageData(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\/(png|jpeg|webp|gif|svg\+xml)[;,]/i.test(value)
}

// Strips characters that are invalid in file names on Linux, macOS or Windows.
function safeFileName(name: string, fallback = 'pixelforge') {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 100)
  return cleaned || fallback
}

function readCustomDisplays(): DisplayPreset[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(CUSTOM_DISPLAYS_KEY) ?? '[]')
    if (!Array.isArray(value)) return []
    return value.filter((item): item is DisplayPreset => !!item && typeof item === 'object'
      && typeof item.id === 'string' && item.id.startsWith('custom-')
      && typeof item.name === 'string' && typeof item.controller === 'string'
      && displayKinds.includes(item.kind)
      && Number.isInteger(item.width) && item.width >= 8 && item.width <= 2048
      && Number.isInteger(item.height) && item.height >= 8 && item.height <= 2048
      && typeof item.color === 'boolean')
      .map((item) => ({ id: item.id, name: item.name.slice(0, 80), controller: item.controller.slice(0, 40), kind: item.kind, width: item.width, height: item.height, color: item.color, interface: 'Custom', library: 'esphome' as const }))
  } catch {
    return []
  }
}

function isProject(value: unknown): value is Project {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.name === 'string'
    && (candidate.cloudProjectId === undefined || typeof candidate.cloudProjectId === 'string')
    && (candidate.cloudOwnerId === undefined || typeof candidate.cloudOwnerId === 'string')
    && typeof candidate.displayId === 'string'
    && Number.isFinite(candidate.width) && Number(candidate.width) >= 8 && Number(candidate.width) <= 2048
    && Number.isFinite(candidate.height) && Number(candidate.height) >= 8 && Number(candidate.height) <= 2048
    && typeof candidate.color === 'boolean'
    && (candidate.sourceImportVersion === undefined || Number.isInteger(candidate.sourceImportVersion))
    && (candidate.sourceCode === undefined || typeof candidate.sourceCode === 'string')
    && (candidate.sourceFormat === undefined || candidate.sourceFormat === 'arduino' || candidate.sourceFormat === 'esphome')
    && Array.isArray(candidate.elements)
    && candidate.elements.every((element: unknown) => {
      if (!element || typeof element !== 'object') return false
      const item = element as Record<string, unknown>
      return typeof item.id === 'string' && typeof item.name === 'string'
        && typeof item.kind === 'string' && elementKinds.includes(item.kind as CanvasElement['kind'])
        && ['x', 'y', 'width', 'height', 'radius', 'fontSize'].every((key) => Number.isFinite(item[key]))
        && typeof item.text === 'string' && typeof item.fill === 'string' && typeof item.stroke === 'string'
        && typeof item.fontFamily === 'string'
        && (item.dynamicVariables === undefined || Array.isArray(item.dynamicVariables) && item.dynamicVariables.every((id) => typeof id === 'string'))
        && (item.textAnchor === undefined || item.textAnchor === 'start' || item.textAnchor === 'middle' || item.textAnchor === 'end')
        && (item.textBaseline === undefined || item.textBaseline === 'hanging' || item.textBaseline === 'central' || item.textBaseline === 'text-after-edge' || item.textBaseline === 'alphabetic')
        && (item.sourceBranchPath === undefined || Array.isArray(item.sourceBranchPath) && item.sourceBranchPath.every((branch) =>
          !!branch && typeof branch.id === 'string' && Number.isInteger(branch.choice),
        ))
        && (item.repeatAxis === undefined || item.repeatAxis === 'x' || item.repeatAxis === 'y')
        && (item.repeatOffsets === undefined || Array.isArray(item.repeatOffsets) && item.repeatOffsets.every((offset) => Number.isFinite(offset)))
        && (item.fontWeight === 'normal' || item.fontWeight === 'bold')
        && (item.kind !== 'image' || isSafeImageData(item.imageData))
        && (item.imageData === undefined || isSafeImageData(item.imageData))
    })
    && (candidate.sourceTopics === undefined || Array.isArray(candidate.sourceTopics) && candidate.sourceTopics.every((topic) =>
      !!topic && typeof topic === 'object' && typeof topic.id === 'string' && typeof topic.topic === 'string',
    ))
    && (candidate.sourceBranchGroups === undefined || Array.isArray(candidate.sourceBranchGroups) && candidate.sourceBranchGroups.every((group: unknown) => {
      if (!group || typeof group !== 'object') return false
      const item = group as Record<string, unknown>
      return typeof item.id === 'string' && typeof item.label === 'string'
        && Array.isArray(item.choices) && item.choices.every((choice: unknown) => typeof choice === 'string')
        && (item.parentPath === undefined || Array.isArray(item.parentPath) && item.parentPath.every((branch: unknown) =>
          !!branch && typeof branch === 'object'
          && typeof (branch as Record<string, unknown>).id === 'string'
          && Number.isInteger((branch as Record<string, unknown>).choice),
        ))
    }))
    && (candidate.sourceBranchSelection === undefined || !!candidate.sourceBranchSelection && typeof candidate.sourceBranchSelection === 'object' && Object.values(candidate.sourceBranchSelection).every(Number.isInteger))
}

const makeElement = (kind: CanvasElement['kind'], index: number): CanvasElement => {
  const common = { id: crypto.randomUUID(), x: 12 + index * 3, y: 12 + index * 3, width: 40, height: 20, text: '', fill: '#c3f36b', stroke: '#c3f36b', radius: 4, fontSize: 12, fontFamily: 'monospace', fontWeight: 'normal' as const }
  if (kind === 'text') return { ...common, kind, name: 'Text', width: 72, height: 16, text: 'New text', fill: '#e7e7e7', stroke: 'none', radius: 0, fontSize: 12 }
  if (kind === 'circle') return { ...common, kind, name: 'Circle', width: 24, height: 24, radius: 12 }
  if (kind === 'line') return { ...common, kind, name: 'Line', width: 32, height: 0, fill: 'none', stroke: '#c3f36b', radius: 0 }
  if (kind === 'image') return { ...common, kind, name: 'Image', width: 40, height: 40, fill: 'none', stroke: 'none', radius: 0 }
  return { ...common, kind, name: 'Rectangle' }
}

function makeProject(display = displays[0]): Project {
  return { name: 'Weather station', displayId: display.id, width: display.width, height: display.height, color: display.color, elements: initialElements.map((item) => ({ ...item })) }
}

// Horizontal and vertical shift from an element's x/y to the top-left corner of its box.
// Imported text can be anchored at its centre or end, and on its baseline.
function anchorShift(element: CanvasElement) {
  return {
    x: element.textAnchor === 'middle' ? element.width / 2 : element.textAnchor === 'end' ? element.width : 0,
    y: element.textBaseline === 'central' ? element.height / 2 : element.textBaseline === 'text-after-edge' || element.textBaseline === 'alphabetic' ? element.height : 0,
  }
}

/** The area an element covers on the screen, including repeated copies of imported lines. */
function elementBounds(element: CanvasElement) {
  if (element.kind === 'text') {
    const shift = anchorShift(element)
    const left = element.x - shift.x
    const top = element.y - shift.y
    return { left, top, right: left + element.width, bottom: top + element.height }
  }
  const repeatMin = Math.min(0, ...(element.repeatOffsets ?? []))
  const repeatMax = Math.max(0, ...(element.repeatOffsets ?? []))
  const x1 = element.x + (element.repeatAxis === 'x' ? repeatMin : 0)
  const y1 = element.y + (element.repeatAxis === 'y' ? repeatMin : 0)
  const x2 = element.x + element.width + (element.repeatAxis === 'x' ? repeatMax : 0)
  const y2 = element.y + element.height + (element.repeatAxis === 'y' ? repeatMax : 0)
  return { left: Math.min(x1, x2), top: Math.min(y1, y2), right: Math.max(x1, x2), bottom: Math.max(y1, y2) }
}

function elementExceedsDisplay(element: CanvasElement, width: number, height: number) {
  const { left, top, right, bottom } = elementBounds(element)
  return left < 0 || top < 0 || right > width || bottom > height
}

// Per-channel lookup table that turns the luminance of a pixel into the lit/unlit color of a
// monochrome panel. It uses the same thresholds as the PNG render and the generated code.
function monoTable(kind: DisplayKind, channel: 0 | 1 | 2) {
  const paper = kind === 'E-Paper'
  const on = paper ? [27, 27, 27] : [238, 246, 255]
  const off = paper ? [238, 234, 224] : [8, 10, 14]
  return Array.from({ length: 256 }, (_, value) => {
    const lit = paper ? value < PAPER_INK_THRESHOLD : value > OLED_ON_THRESHOLD
    return ((lit ? on : off)[channel] / 255).toFixed(4)
  }).join(' ')
}

/** Number field that lets you type intermediate values (empty, "-") without corrupting the project. */
function NumberInput({ value, onCommit, min, max, label }: { value: number; onCommit: (value: number) => void; min?: number; max?: number; label?: string }) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  return <input className="number-input" type="number" aria-label={label} value={draft} min={min} max={max} onChange={(event) => {
    setDraft(event.target.value)
    const parsed = Number(event.target.value)
    if (event.target.value.trim() === '' || !Number.isFinite(parsed)) return
    onCommit(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, parsed)))
  }} onBlur={() => setDraft(String(value))} />
}

function measureImportedText(elements: CanvasElement[]) {
  const context = document.createElement('canvas').getContext('2d')
  if (!context) return elements
  return elements.map((element) => {
    if (element.kind !== 'text') return element
    context.font = `${element.fontWeight} ${element.fontSize}px ${element.fontFamily}`
    const metrics = context.measureText(element.text)
    return {
      ...element,
      width: Math.max(1, Math.ceil(metrics.width)),
      height: Math.max(1, Math.ceil(metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent)),
    }
  })
}

function migrateSourceProject(value: Project): Project {
  if (!value.sourceCode || !value.sourceFormat) return value
  const parsed = parseDisplaySource(value.sourceCode, value.sourceFormat)
  const measuredElements = measureImportedText(parsed.elements)
  const importedElements = new Map(measuredElements.map((element) => [element.id, element]))
  const currentIds = new Set(value.elements.map((element) => element.id))
  const resetPreviewState = value.sourceImportVersion !== SOURCE_IMPORT_VERSION
  const elements = value.elements.map((element) => {
    const imported = importedElements.get(element.id)
    if (!imported) return element
    return {
      ...imported,
      ...element,
      ...(resetPreviewState && imported.kind === 'text'
        ? { x: imported.x, y: imported.y, width: imported.width, height: imported.height, text: imported.text }
        : {}),
      dynamicVariables: imported.dynamicVariables,
      sourceBranchPath: imported.sourceBranchPath,
      textAnchor: imported.textAnchor,
      textBaseline: imported.textBaseline,
      repeatAxis: imported.repeatAxis,
      repeatOffsets: imported.repeatOffsets,
    }
  })
  if (!value.sourceBranchGroups) elements.push(...measuredElements.filter((element) => !currentIds.has(element.id)))
  const topicIds = new Set(parsed.sourceTopics.map((topic) => topic.id))
  const sourceTopics = (value.sourceTopics ?? parsed.sourceTopics).filter((topic) => topicIds.has(topic.id))
  return {
    ...value,
    sourceImportVersion: SOURCE_IMPORT_VERSION,
    sourceTopics,
    sourceBranchGroups: parsed.sourceBranchGroups,
    sourceBranchSelection: Object.fromEntries(parsed.sourceBranchGroups.map((group) => [
      group.id,
      resetPreviewState ? parsed.sourceBranchSelection[group.id] : value.sourceBranchSelection?.[group.id] ?? parsed.sourceBranchSelection[group.id] ?? 0,
    ])),
    elements,
  }
}

let savedProjectWasUnreadable = false

function readSavedProject(): Project {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(STORAGE_KEY)
    if (!saved) return makeProject()
    const value: unknown = JSON.parse(saved)
    if (!isProject(value)) {
      throw new Error('The stored project file has an invalid format.')
    }
    return migrateSourceProject(value)
  } catch (error) {
    console.error('Failed to load the saved project:', error)
    // Autosave would overwrite the unreadable copy right away; keep it so nothing is lost for good.
    if (saved) {
      try {
        localStorage.setItem(STORAGE_BACKUP_KEY, saved)
        savedProjectWasUnreadable = true
      } catch (backupError) {
        console.error('Failed to back up the unreadable project:', backupError)
      }
    }
    return makeProject()
  }
}

function App() {
  const [project, setProject] = useState<Project>(readSavedProject)
  // Always the latest project, so async callbacks (image loading, cloud requests) never apply
  // their change on top of a stale copy and silently drop edits made in the meantime.
  const projectRef = useRef(project)
  projectRef.current = project
  const historyMergeRef = useRef<{ key: string; time: number } | null>(null)
  const [mobilePanel, setMobilePanel] = useState<'library' | 'properties' | null>(null)
  const [isRenamingProject, setIsRenamingProject] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>('temperature')
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<(typeof categories)[number]>('All')
  const [activeTab, setActiveTab] = useState<'design' | 'code'>('design')
  const [rightTab, setRightTab] = useState<'properties' | 'layers'>('properties')
  const [zoom, setZoom] = useState(1)
  const [grid, setGrid] = useState(true)
  const [codeTarget, setCodeTarget] = useState<CodeTarget>('arduino')
  const [isCodeOpen, setIsCodeOpen] = useState(false)
  const [isSourceOpen, setIsSourceOpen] = useState(false)
  const [sourceDraft, setSourceDraft] = useState('')
  const [sourceDraftFormat, setSourceDraftFormat] = useState<'arduino' | 'esphome'>('arduino')
  const [sourceWarnings, setSourceWarnings] = useState<string[]>([])
  const [sourceFileName, setSourceFileName] = useState('')
  const [isCustomOpen, setIsCustomOpen] = useState(false)
  const [isRenderOpen, setIsRenderOpen] = useState(false)
  const [renderScale, setRenderScale] = useState(0)
  const [renderBezel, setRenderBezel] = useState(true)
  const [renderAllStates, setRenderAllStates] = useState(false)
  const [renderResult, setRenderResult] = useState<{ url: string; blob: Blob; width: number; height: number; count: number } | null>(null)
  const [renderError, setRenderError] = useState('')
  const [customDisplays, setCustomDisplays] = useState<DisplayPreset[]>(readCustomDisplays)
  const [toast, setToast] = useState('')
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved')
  const [account, setAccount] = useState<AccountUser | null>(null)
  const [isAccountOpen, setIsAccountOpen] = useState(false)
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login')
  const [authUsername, setAuthUsername] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [cloudBusy, setCloudBusy] = useState(false)
  const [cloudProjects, setCloudProjects] = useState<CloudProjectSummary[]>([])
  const [cloudError, setCloudError] = useState('')
  const [allowRegistration, setAllowRegistration] = useState(true)
  const [isPasswordOpen, setIsPasswordOpen] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [clipboardElement, setClipboardElement] = useState<CanvasElement | null>(null)
  const [history, setHistory] = useState<Project[]>([])
  const [future, setFuture] = useState<Project[]>([])
  const canvasStageRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const importRef = useRef<HTMLInputElement>(null)
  const imageImportRef = useRef<HTMLInputElement>(null)
  const sourceImportRef = useRef<HTMLInputElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const dragRef = useRef<{ id: string; mode: 'move' | 'resize'; startX: number; startY: number; snapshot: Project; moved: boolean } | null>(null)

  useEffect(() => {
    if (savedProjectWasUnreadable) setToast('The autosaved project could not be read; a backup copy was kept in browser storage')
  }, [])

  useEffect(() => {
    if (__STATIC_DEMO__) return
    getCurrentUser().then(setAccount).catch((error: unknown) => {
      console.error('Failed to check the account:', error)
      setToast('Could not connect to the account server')
    })
    getServerConfig().then((config) => setAllowRegistration(config.allowRegistration)).catch(() => {})
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem(CUSTOM_DISPLAYS_KEY, JSON.stringify(customDisplays))
    } catch (error) {
      console.error('Failed to save custom displays:', error)
    }
  }, [customDisplays])

  useEffect(() => {
    const stage = canvasStageRef.current
    if (!stage) return
    const onWheel = (event: globalThis.WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      setZoom((value) => clampZoom(value + (event.deltaY < 0 ? .1 : -.1)))
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [])

  const allDisplays = useMemo(() => [...customDisplays, ...displays], [customDisplays])
  const display = allDisplays.find((item) => item.id === project.displayId) ?? {
    id: project.displayId, name: 'Custom screen', controller: 'Custom', kind: 'TFT' as const,
    width: project.width, height: project.height, color: project.color, interface: 'Custom', library: 'esphome' as const,
  }
  const filteredDisplays = useMemo(() => allDisplays.filter((item) =>
    (category === 'All' || item.kind === category)
    && `${item.name} ${item.controller} ${item.boardFamily ?? ''} ${item.width} ${item.height}`.toLowerCase().includes(search.toLowerCase()),
  ), [allDisplays, category, search])
  const selected = project.elements.find((element) => element.id === selectedId) ?? null
  const visibleElements = project.elements.filter((element) => isElementVisible(element, project.sourceBranchSelection))
  const renderStateCount = useMemo(() => screenStates(project).length, [project])
  const offscreenElements = visibleElements.filter((element) => elementExceedsDisplay(element, project.width, project.height)).length
  const importedSource = project.sourceCode && project.sourceFormat ? updateImportedSource(project) : null
  const activeSourceWarnings = importedSource?.warnings ?? sourceWarnings
  const unsupportedCommands = activeSourceWarnings.join(' ').match(/(\d+) command\(s\)/)?.[1]
  const generatedCode = importedSource?.code ?? generateCode(codeTarget, project, display)
  const codeCaveats = [
    project.elements.some((item) => item.kind === 'image') && 'Imported images are not converted to bitmaps; they are marked with a comment in the code.',
    codeTarget === 'esphome' && project.elements.some((item) => item.kind === 'rect' && item.radius > 0) && 'Rounded rectangles are exported as plain rectangles in ESPHome.',
    project.elements.some((item) => item.kind === 'text' && (item.fontFamily !== 'monospace' || item.fontWeight === 'bold')) && 'Font family and weight are mapped to the closest font available in the library.',
  ].filter(Boolean)

  useEffect(() => {
    setSaveState('saving')
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(project))
        setSaveState('saved')
      } catch (error) {
        console.error('Failed to save the project:', error)
        setSaveState('error')
      }
    }, 350)
    return () => window.clearTimeout(timer)
  }, [project])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(''), 2400)
    return () => window.clearTimeout(timer)
  }, [toast])

  const updateProject = (next: Project | ((current: Project) => Project), options: { mergeKey?: string } = {}) => {
    const current = projectRef.current
    const resolved = typeof next === 'function' ? next(current) : next
    if (resolved === current) return
    const now = Date.now()
    const merge = options.mergeKey !== undefined && historyMergeRef.current?.key === options.mergeKey && now - historyMergeRef.current.time < HISTORY_MERGE_MS
    historyMergeRef.current = options.mergeKey === undefined ? null : { key: options.mergeKey, time: now }
    if (!merge) setHistory((items) => [...items.slice(-(HISTORY_LIMIT - 1)), current])
    setFuture([])
    projectRef.current = resolved
    setProject(resolved)
  }

  const refreshCloudProjects = async () => {
    setCloudError('')
    try {
      setCloudProjects(await getCloudProjects())
    } catch (error) {
      console.error('Failed to load cloud projects:', error)
      setCloudError(error instanceof Error ? error.message : 'Failed to load projects')
    }
  }

  const openAccount = () => {
    setCloudError('')
    setIsAccountOpen(true)
    if (account) void refreshCloudProjects()
  }

  const submitAuth = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAuthBusy(true)
    setCloudError('')
    try {
      const user = await signIn(authUsername, authPassword, authMode === 'register')
      setAccount(user)
      setAuthPassword('')
      await refreshCloudProjects()
      setToast(authMode === 'register' ? 'Account created' : 'Signed in')
    } catch (error) {
      console.error('Sign-in failed:', error)
      setCloudError(error instanceof Error ? error.message : 'Sign-in failed')
    } finally {
      setAuthBusy(false)
    }
  }

  const saveWebProject = async () => {
    if (!account) {
      openAccount()
      setToast('Sign in to sync the project')
      return
    }
    setCloudBusy(true)
    setCloudError('')
    try {
      const savedProject = await saveCloudProject(project, account.id)
      // Only take over the cloud ids: the user may have kept editing while the request ran.
      setProject((current) => ({ ...current, cloudProjectId: savedProject.cloudProjectId, cloudOwnerId: savedProject.cloudOwnerId }))
      setCloudProjects(await getCloudProjects())
      setToast('Web project saved to the cloud')
    } catch (error) {
      console.error('Failed to save the cloud project:', error)
      setCloudError(error instanceof Error ? error.message : 'Failed to save the project')
      setToast('Failed to sync the project')
    } finally {
      setCloudBusy(false)
    }
  }

  const openCloudProject = async (id: string) => {
    setCloudBusy(true)
    setCloudError('')
    try {
      const loaded = migrateSourceProject({ ...await loadCloudProject(id), cloudOwnerId: account?.id })
      updateProject(loaded)
      setSelectedId(loaded.elements[0]?.id ?? null)
      setIsAccountOpen(false)
      setToast(`Loaded project “${loaded.name}”`)
    } catch (error) {
      console.error('Failed to load the cloud project:', error)
      setCloudError(error instanceof Error ? error.message : 'Failed to load the project')
    } finally {
      setCloudBusy(false)
    }
  }

  const removeCloudProject = async (item: CloudProjectSummary) => {
    if (!window.confirm(`Delete cloud project “${item.name}”?`)) return
    setCloudBusy(true)
    setCloudError('')
    try {
      await deleteCloudProject(item.id)
      setCloudProjects((items) => items.filter((projectItem) => projectItem.id !== item.id))
      setProject((current) => current.cloudProjectId === item.id && current.cloudOwnerId === account?.id
        ? { ...current, cloudProjectId: undefined, cloudOwnerId: undefined }
        : current)
    } catch (error) {
      console.error('Failed to delete the cloud project:', error)
      setCloudError(error instanceof Error ? error.message : 'Failed to delete the project')
    } finally {
      setCloudBusy(false)
    }
  }

  const submitPasswordChange = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAuthBusy(true)
    setCloudError('')
    try {
      await changePassword(currentPassword, newPassword)
      setCurrentPassword('')
      setNewPassword('')
      setIsPasswordOpen(false)
      setToast('Password changed; other devices were signed out')
    } catch (error) {
      console.error('Failed to change the password:', error)
      setCloudError(error instanceof Error ? error.message : 'Failed to change the password')
    } finally {
      setAuthBusy(false)
    }
  }

  const logout = async () => {
    setAuthBusy(true)
    setCloudError('')
    try {
      await signOut()
      getServerConfig().then((config) => setAllowRegistration(config.allowRegistration)).catch(() => {})
      setAccount(null)
      setCloudProjects([])
      setIsAccountOpen(false)
      setToast('Signed out')
    } catch (error) {
      console.error('Failed to sign out:', error)
      setCloudError(error instanceof Error ? error.message : 'Failed to sign out')
    } finally {
      setAuthBusy(false)
    }
  }

  const selectDisplay = (item: DisplayPreset) => {
    const scale = Math.min(item.width / project.width, item.height / project.height)
    const offsetX = (item.width - project.width * scale) / 2
    const offsetY = (item.height - project.height * scale) / 2
    const elements = project.elements.map((element) => ({
      ...element,
      x: Math.round(element.x * scale + offsetX),
      y: Math.round(element.y * scale + offsetY),
      // Lines keep their direction (negative or zero length is valid); boxes need at least 1 px.
      width: element.kind === 'line' ? Math.round(element.width * scale) : Math.max(1, Math.round(element.width * scale)),
      height: element.kind === 'line' ? Math.round(element.height * scale) : Math.max(1, Math.round(element.height * scale)),
      radius: Math.round(element.radius * scale),
      fontSize: Math.max(5, Math.round(element.fontSize * scale)),
    }))
    updateProject({ ...project, displayId: item.id, width: item.width, height: item.height, color: item.color, elements })
    setSelectedId(null)
    setMobilePanel(null)
    setToast(`${item.name} · ${item.width} × ${item.height}`)
  }

  const addElement = (kind: CanvasElement['kind']) => {
    const item = makeElement(kind, project.elements.length)
    item.width = Math.min(item.width, project.width)
    item.height = Math.min(item.height, project.height)
    item.x = Math.min(item.x, project.width - item.width)
    item.y = Math.min(item.y, project.height - item.height)
    if (kind === 'text') item.fontSize = Math.min(item.fontSize, project.height)
    updateProject({ ...project, elements: [...project.elements, item] })
    setSelectedId(item.id)
  }

  const addRoundedRectangle = () => {
    const item = makeElement('rect', project.elements.length)
    item.radius = Math.min(10, Math.floor(Math.min(item.width, item.height) / 2))
    item.width = Math.min(item.width, project.width)
    item.height = Math.min(item.height, project.height)
    item.x = Math.min(item.x, project.width - item.width)
    item.y = Math.min(item.y, project.height - item.height)
    updateProject({ ...project, elements: [...project.elements, item] })
    setSelectedId(item.id)
  }

  const importImage = (file?: File) => {
    if (!file) return
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      setToast('Choose a PNG, JPEG, WebP or GIF image')
      return
    }
    if (file.size > 2 * 1024 * 1024) {
      setToast('The image must not exceed 2 MB')
      return
    }
    const reader = new FileReader()
    reader.onerror = () => setToast('Failed to read the image')
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        setToast('Failed to load the image')
        return
      }
      const dataUrl = reader.result
      const image = new window.Image()
      image.onerror = () => setToast('The file could not be opened as an image')
      image.onload = () => {
        const ratio = Math.min(1, 64 / Math.max(image.naturalWidth, image.naturalHeight))
        const item = { ...makeElement('image', project.elements.length), name: file.name.replace(/\.[^.]+$/, ''), width: Math.max(1, Math.round(image.naturalWidth * ratio)), height: Math.max(1, Math.round(image.naturalHeight * ratio)), imageData: dataUrl }
        updateProject((current) => ({ ...current, elements: [...current.elements, item] }))
        setSelectedId(item.id)
      }
      image.src = dataUrl
    }
    reader.readAsDataURL(file)
    if (imageImportRef.current) imageImportRef.current.value = ''
  }

  const importSourceFile = async (file?: File) => {
    if (!file) return
    if (file.size > 2 * 1024 * 1024) {
      setToast('The source file must not exceed 2 MB')
      return
    }
    const extension = file.name.split('.').pop()?.toLowerCase()
    if (!['ino', 'cpp', 'c', 'h', 'hpp', 'yaml', 'yml', 'txt'].includes(extension ?? '')) {
      setToast('Supported files: Arduino C++ (.ino/.cpp/.h) and ESPHome (.yaml/.yml)')
      return
    }
    try {
      setSourceDraft(await file.text())
      setSourceFileName(file.name.replace(/\.[^.]+$/, '').slice(0, 80))
      setSourceDraftFormat(extension === 'yaml' || extension === 'yml' ? 'esphome' : 'arduino')
      setSourceWarnings([])
      setIsSourceOpen(true)
    } catch (error) {
      console.error('Failed to read the source code:', error)
      setToast('Failed to read the source file')
    } finally {
      if (sourceImportRef.current) sourceImportRef.current.value = ''
    }
  }

  const openSourceImport = () => {
    setSourceFileName('')
    setSourceDraft(project.sourceCode ?? '')
    setSourceDraftFormat(project.sourceFormat ?? 'arduino')
    setSourceWarnings(project.sourceCode && project.sourceFormat ? parseDisplaySource(project.sourceCode, project.sourceFormat).warnings : [])
    setIsSourceOpen(true)
  }

  const applyImportedSource = () => {
    if (!sourceDraft.trim()) {
      setToast('Upload a file or paste code')
      return
    }
    const parsed = parseDisplaySource(sourceDraft, sourceDraftFormat)
    const next = { ...project, ...(sourceFileName ? { name: sourceFileName } : {}), elements: measureImportedText(parsed.elements), sourceCode: sourceDraft, sourceFormat: sourceDraftFormat, sourceTopics: parsed.sourceTopics, sourceBranchGroups: parsed.sourceBranchGroups, sourceBranchSelection: parsed.sourceBranchSelection, sourceImportVersion: SOURCE_IMPORT_VERSION }
    setSourceWarnings(parsed.warnings)
    let imported = next
    setSelectedId(parsed.elements[0]?.id ?? null)
    if (parsed.suggestedDisplayId) {
      const matched = allDisplays.find((item) => item.id === parsed.suggestedDisplayId)
      if (matched) {
        // Keep the rotated size from the source (e.g. a 135×240 panel with `rotation: 90`).
        const size = parsed.suggestedSize ?? matched
        imported = { ...next, displayId: matched.id, width: size.width, height: size.height, color: matched.color }
      }
    } else if (parsed.suggestedSize) {
      imported = {
        ...next,
        displayId: `imported-custom-${parsed.suggestedSize.width}x${parsed.suggestedSize.height}`,
        width: parsed.suggestedSize.width,
        height: parsed.suggestedSize.height,
        color: !/U8G2|SSD1306|SH1106|SSD1327|epaper/i.test(sourceDraft),
      }
    }
    updateProject(migrateSourceProject(imported))
    setCodeTarget(sourceDraftFormat === 'esphome' ? 'esphome' : 'arduino')
    setIsSourceOpen(false)
    setToast(parsed.elements.length ? `Objects imported: ${parsed.elements.length}` : 'Source loaded; no drawing commands recognized')
  }

  const updateElement = (id: string, patch: Partial<CanvasElement>) => {
    updateProject((current) => ({ ...current, elements: current.elements.map((item) => item.id === id ? { ...item, ...patch } : item) }), { mergeKey: `${id}:${Object.keys(patch).sort().join(',')}` })
  }

  const alignSelected = (edge: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom') => {
    if (!selected) return
    const bounds = elementBounds(selected)
    const dx = edge === 'left' ? -bounds.left : edge === 'right' ? project.width - bounds.right : edge === 'center' ? Math.round((project.width - bounds.left - bounds.right) / 2) : 0
    const dy = edge === 'top' ? -bounds.top : edge === 'bottom' ? project.height - bounds.bottom : edge === 'middle' ? Math.round((project.height - bounds.top - bounds.bottom) / 2) : 0
    if (dx || dy) updateProject((current) => ({ ...current, elements: current.elements.map((item) => item.id === selected.id ? { ...item, x: item.x + dx, y: item.y + dy } : item) }))
  }

  const updateSourceTopic = (id: string, topic: string) => {
    const sourceTopics = project.sourceTopics
      ?? (project.sourceCode && project.sourceFormat ? parseDisplaySource(project.sourceCode, project.sourceFormat).sourceTopics : [])
    updateProject({
      ...project,
      sourceTopics: [...sourceTopics.filter((item) => item.id !== id), { id, topic }],
    }, { mergeKey: `topic:${id}` })
  }

  const point = (event: PointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current
    const matrix = svg?.getScreenCTM()
    if (!svg || !matrix) return { x: 0, y: 0 }
    const cursor = svg.createSVGPoint()
    cursor.x = event.clientX
    cursor.y = event.clientY
    const transformed = cursor.matrixTransform(matrix.inverse())
    return { x: transformed.x, y: transformed.y }
  }

  const beginDrag = (event: PointerEvent<SVGElement>, item: CanvasElement, mode: 'move' | 'resize') => {
    event.stopPropagation()
    const cursor = point(event as PointerEvent<SVGSVGElement>)
    // The undo step is recorded on the first real movement, so a plain click does not create one.
    dragRef.current = { id: item.id, mode, startX: cursor.x, startY: cursor.y, snapshot: project, moved: false }
    setSelectedId(item.id)
    setRightTab('properties')
    svgRef.current?.setPointerCapture(event.pointerId)
  }

  const moveElement = (event: PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const cursor = point(event)
    // With the grid on, positions and sizes snap to the grid step shown on the canvas.
    const step = grid ? (project.width > 200 ? 10 : 4) : 1
    const snap = (value: number) => Math.round(value / step) * step
    const original = drag.snapshot.elements.find((item) => item.id === drag.id)
    if (!original) return
    // Sizes change by the distance the pointer travelled, so anchored (centred or right-aligned)
    // text keeps its size when the resize starts instead of jumping.
    const deltaX = cursor.x - drag.startX
    const deltaY = cursor.y - drag.startY
    // Lines may point in any direction, so their width/height can be zero or negative.
    const minSize = original.kind === 'line' ? -Infinity : 4
    const raw = drag.mode === 'move'
      ? { x: Math.round(original.x + deltaX), y: Math.round(original.y + deltaY) }
      : { width: Math.max(minSize, Math.round(original.width + deltaX)), height: Math.max(minSize, Math.round(original.height + deltaY)) }
    if (!drag.moved && Object.entries(raw).every(([key, value]) => original[key as keyof typeof raw] === value)) return
    const patch = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, key === 'width' || key === 'height' ? Math.max(minSize, snap(value)) : snap(value)]))
    if (!drag.moved) {
      drag.moved = true
      historyMergeRef.current = null
      setHistory((items) => [...items.slice(-(HISTORY_LIMIT - 1)), drag.snapshot])
      setFuture([])
    }
    setProject((current) => ({ ...current, elements: current.elements.map((item) => item.id === drag.id ? { ...item, ...patch } : item) }))
  }

  const endDrag = () => { dragRef.current = null }

  const undo = () => {
    const previous = history[history.length - 1]
    if (!previous) return
    historyMergeRef.current = null
    setHistory((items) => items.slice(0, -1))
    setFuture((items) => [...items, project])
    setProject(previous)
  }

  const redo = () => {
    const next = future[future.length - 1]
    if (!next) return
    historyMergeRef.current = null
    setFuture((items) => items.slice(0, -1))
    setHistory((items) => [...items.slice(-(HISTORY_LIMIT - 1)), project])
    setProject(next)
  }

  const removeSelected = () => {
    if (!selectedId) return
    updateProject({ ...project, elements: project.elements.filter((item) => item.id !== selectedId) })
    setSelectedId(null)
  }

  const duplicateSelected = () => {
    if (!selected) return
    const copy = { ...selected, id: crypto.randomUUID(), name: `${selected.name} copy`, x: selected.x + 4, y: selected.y + 4 }
    updateProject({ ...project, elements: [...project.elements, copy] })
    setSelectedId(copy.id)
  }

  const pasteClipboardElement = () => {
    if (!clipboardElement) return
    const copy = { ...clipboardElement, id: crypto.randomUUID(), name: `${clipboardElement.name} copy`, x: clipboardElement.x + 4, y: clipboardElement.y + 4 }
    updateProject({ ...project, elements: [...project.elements, copy] })
    // The next paste lands a little further, instead of exactly on top of this copy.
    setClipboardElement({ ...clipboardElement, x: copy.x, y: copy.y })
    setSelectedId(copy.id)
    setRightTab('properties')
  }

  /** step: ±1 moves one layer; toEnd moves to the very front (1) or back (-1). */
  const moveLayer = (direction: -1 | 1, toEnd = false) => {
    if (!selected) return
    const index = project.elements.findIndex((item) => item.id === selected.id)
    if (direction === 1 && index === project.elements.length - 1 || direction === -1 && index === 0) return
    const elements = [...project.elements]
    elements.splice(index, 1)
    const target = toEnd ? (direction === 1 ? elements.length : 0) : index + direction
    elements.splice(target, 0, selected)
    updateProject({ ...project, elements })
  }

  const renameProject = (name: string) => {
    const trimmed = name.trim().slice(0, 120)
    if (trimmed && trimmed !== project.name) updateProject({ ...project, name: trimmed })
    setIsRenamingProject(false)
  }

  const deleteCustomDisplay = (item: DisplayPreset) => {
    if (!window.confirm(`Delete the custom display “${item.name}”? Projects that use it keep their size.`)) return
    setCustomDisplays((items) => items.filter((custom) => custom.id !== item.id))
  }

  const download = (content: BlobPart, filename: string, type: string) => {
    const url = URL.createObjectURL(new Blob([content], { type }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const saveProject = () => download(JSON.stringify(project, null, 2), `${safeFileName(project.name).toLowerCase().replace(/\s+/g, '-')}.pixelforge.json`, 'application/json')

  const importProject = async (file?: File) => {
    if (!file) return
    try {
      const imported: unknown = JSON.parse(await file.text())
      if (!isProject(imported)) {
        throw new Error('This file does not look like a PixelForge project.')
      }
      // Same upgrade path as autosaved and cloud projects, so older imported sources stay in sync.
      updateProject(migrateSourceProject(imported))
      setSelectedId(null)
      setToast('Project imported')
    } catch (error) {
      console.error('Project import failed:', error)
      setToast(error instanceof Error ? error.message : 'Failed to read the project')
    } finally {
      if (importRef.current) importRef.current.value = ''
    }
  }

  const exportSvg = () => {
    if (!svgRef.current) return
    const clone = svgRef.current.cloneNode(true) as SVGSVGElement
    clone.removeAttribute('class')
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    clone.setAttribute('width', String(project.width))
    clone.setAttribute('height', String(project.height))
    clone.querySelectorAll('[data-selection]').forEach((node) => node.remove())
    clone.querySelectorAll('[data-editor-grid]').forEach((node) => node.remove())
    download(new XMLSerializer().serializeToString(clone), `${safeFileName(project.name)}.svg`, 'image/svg+xml')
    setToast('SVG exported')
  }

  const exportPng = () => {
    if (!svgRef.current) return
    const clone = svgRef.current.cloneNode(true) as SVGSVGElement
    clone.removeAttribute('class')
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    clone.setAttribute('width', String(project.width))
    clone.setAttribute('height', String(project.height))
    clone.querySelectorAll('[data-selection]').forEach((node) => node.remove())
    clone.querySelectorAll('[data-editor-grid]').forEach((node) => node.remove())
    const source = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml;charset=utf-8' }))
    const image = new window.Image()
    image.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = project.width
      canvas.height = project.height
      const context = canvas.getContext('2d')
      if (!context) {
        URL.revokeObjectURL(source)
        setToast('This browser does not support PNG export')
        return
      }
      context.drawImage(image, 0, 0)
      canvas.toBlob((blob) => {
        URL.revokeObjectURL(source)
        if (!blob) {
          setToast('Failed to render PNG')
          return
        }
        download(blob, `${safeFileName(project.name)}.png`, 'image/png')
        setToast('PNG exported')
      })
    }
    image.onerror = () => {
      URL.revokeObjectURL(source)
      setToast('Failed to export PNG')
    }
    image.src = source
  }

  const gridStep = project.width > 200 ? 10 : 4
  const displayKind = display.kind
  const displayLabel = display.boardFamily ?? display.name
  useEffect(() => {
    if (!isRenderOpen) return
    let cancelled = false
    let url = ''
    setRenderError('')
    const options = { scale: renderScale, bezel: renderBezel }
    const job = renderAllStates && renderStateCount > 1
      ? renderSheet(project, displayKind, displayLabel, options)
      : renderFramed(project, displayKind, options).then((canvas) => ({ canvas, count: 1 }))
    job
      .then(async ({ canvas, count }) => {
        const blob = await canvasToBlob(canvas)
        if (cancelled) return
        url = URL.createObjectURL(blob)
        setRenderResult({ url, blob, width: canvas.width, height: canvas.height, count })
      })
      .catch((error: unknown) => {
        if (!cancelled) setRenderError(error instanceof Error ? error.message : 'Failed to render')
      })
    return () => {
      cancelled = true
      if (url) window.setTimeout(() => URL.revokeObjectURL(url), 0)
    }
  }, [isRenderOpen, renderScale, renderBezel, renderAllStates, renderStateCount, project, displayKind, displayLabel])

  const openRender = () => {
    setRenderResult(null)
    setIsRenderOpen(true)
  }

  const downloadRender = () => {
    if (!renderResult) return
    const suffix = renderResult.count > 1 ? '-states' : ''
    download(renderResult.blob, `${safeFileName(project.name).toLowerCase().replace(/\s+/g, '-')}${suffix}.png`, 'image/png')
    setToast(renderResult.count > 1 ? `Rendered ${renderResult.count} screen states` : 'Render saved')
  }

  const addCustomDisplay = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const width = Number(data.get('width'))
    const height = Number(data.get('height'))
    const controller = String(data.get('controller') || 'Custom')
    const kind = String(data.get('kind')) as DisplayKind
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8 || width > 2048 || height > 2048) {
      setToast('Resolution must be between 8 and 2048 pixels')
      return
    }
    const item: DisplayPreset = {
      id: `custom-${crypto.randomUUID()}`, name: String(data.get('name') || 'Custom display'),
      controller, kind, width, height, color: data.get('color') === 'on', interface: 'Custom',
      library: 'esphome',
    }
    setCustomDisplays((items) => [item, ...items])
    selectDisplay(item)
    setIsCustomOpen(false)
  }

  const codeDownload = () => {
    if (!generatedCode) return
    const format = project.sourceFormat ?? codeTarget
    download(generatedCode, format === 'arduino' ? `${safeFileName(project.name).replace(/[^\w-]+/g, '_').replace(/^_+|_+$/g, '') || 'sketch'}.ino` : 'display.yaml', format === 'arduino' ? 'text/plain' : 'text/yaml')
  }

  const copyCode = async () => {
    if (!generatedCode) return
    try {
      await navigator.clipboard.writeText(generatedCode)
      setToast('Copied to clipboard')
    } catch (error) {
      console.error('Failed to copy code:', error)
      setToast('Copy failed. Download the code file instead.')
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modalOpen = isCodeOpen || isSourceOpen || isCustomOpen || isAccountOpen || isRenderOpen
      if (event.key === 'Escape') {
        if (isAccountOpen) { if (!authBusy && !cloudBusy) setIsAccountOpen(false) }
        else if (isRenderOpen) setIsRenderOpen(false)
        else if (isCodeOpen) setIsCodeOpen(false)
        else if (isSourceOpen) setIsSourceOpen(false)
        else if (isCustomOpen) setIsCustomOpen(false)
        else if (mobilePanel) setMobilePanel(null)
        else setSelectedId(null)
        return
      }
      // Shortcuts must not edit the canvas behind an open dialog.
      if (modalOpen) return
      const modifier = event.ctrlKey || event.metaKey
      if (modifier && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setActiveTab('design')
        setMobilePanel('library')
        searchRef.current?.focus()
        searchRef.current?.select()
        return
      }
      // Any form control keeps its native keyboard behaviour (including Backspace in number fields).
      const target = event.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target instanceof HTMLElement && target.isContentEditable) return
      if (modifier && (event.key === '=' || event.key === '+')) {
        event.preventDefault()
        setZoom((value) => clampZoom(value + .1))
        return
      }
      if (modifier && event.key === '-') {
        event.preventDefault()
        setZoom((value) => clampZoom(value - .1))
        return
      }
      if (modifier && event.key === '0') {
        event.preventDefault()
        setZoom(1)
        return
      }
      if (event.key.startsWith('Arrow') && selectedId && !modifier) {
        event.preventDefault()
        const step = event.shiftKey ? 10 : 1
        const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
        const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
        updateProject((current) => ({ ...current, elements: current.elements.map((item) => item.id === selectedId ? { ...item, x: item.x + dx, y: item.y + dy } : item) }), { mergeKey: `${selectedId}:nudge` })
        return
      }
      if (event.key === ']' || event.key === '[') {
        if (!selected) return
        event.preventDefault()
        moveLayer(event.key === ']' ? 1 : -1, modifier)
        return
      }
      if (modifier && event.key.toLowerCase() === 'z' && !event.shiftKey) {
        event.preventDefault()
        undo()
      } else if (modifier && (event.key.toLowerCase() === 'y' || event.key.toLowerCase() === 'z' && event.shiftKey)) {
        event.preventDefault()
        redo()
      } else if (modifier && event.key.toLowerCase() === 'c' && selected) {
        event.preventDefault()
        setClipboardElement({ ...selected })
        setToast('Object copied')
      } else if (modifier && event.key.toLowerCase() === 'v' && clipboardElement) {
        event.preventDefault()
        pasteClipboardElement()
      } else if (modifier && event.key.toLowerCase() === 'd') {
        event.preventDefault()
        duplicateSelected()
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId) {
        event.preventDefault()
        removeSelected()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="PixelForge home">
          <span className="brand-mark"><span /><span /><span /><span /></span>
          <span>pixel<span className="brand-light">forge</span></span>
          <span className="brand-beta">BETA</span>
        </a>
        <div className="top-divider" />
        {isRenamingProject
          ? <input className="project-name-input" autoFocus defaultValue={project.name} maxLength={120} aria-label="Project name"
            onFocus={(event) => event.currentTarget.select()}
            onBlur={(event) => renameProject(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') renameProject(event.currentTarget.value)
              else if (event.key === 'Escape') { event.stopPropagation(); setIsRenamingProject(false) }
            }} />
          : <button className="project-name" title="Rename project" onClick={() => setIsRenamingProject(true)}>{project.name}<ChevronDown size={14} /></button>}
        <div className="save-indicator"><span className={`save-dot ${saveState}`} />{saveState === 'error' ? 'Not saved' : saveState === 'saving' ? 'Saving…' : 'All changes saved'}</div>
        <div className="topbar-spacer" />
        <button className="icon-button quiet top-action" title="Import project" onClick={() => importRef.current?.click()}><FolderIcon /> <span>Open</span></button>
        <button className="icon-button quiet top-action" title="Import existing code" onClick={openSourceImport}><FileCode2 size={15} /><span>{project.sourceCode ? 'Source' : 'Import code'}</span></button>
        <button className="icon-button quiet top-action" title="Export web project as JSON" onClick={saveProject}><Download size={16} /><span>Export JSON</span></button>
        {!__STATIC_DEMO__ && <>
          <button className="icon-button quiet top-action account-action" title="Account and sync" onClick={openAccount}><UserRound size={15} /><span>{account?.username ?? 'Account'}</span></button>
          <button className="button button-secondary save-web-button" onClick={() => void saveWebProject()} disabled={cloudBusy}><Cloud size={15} />{cloudBusy ? 'Syncing…' : 'Save web project'}</button>
        </>}
        <button className="button button-primary" onClick={() => setIsCodeOpen(true)}><Code2 size={16} /> Generate code <ChevronDown size={13} /></button>
        <input ref={importRef} hidden type="file" accept=".json,.pixelforge.json,application/json" onChange={(event) => void importProject(event.target.files?.[0])} />
        <input ref={imageImportRef} hidden type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(event) => importImage(event.target.files?.[0])} />
        <input ref={sourceImportRef} hidden type="file" accept=".ino,.cpp,.c,.h,.hpp,.yaml,.yml,.txt" onChange={(event) => void importSourceFile(event.target.files?.[0])} />
      </header>

      <div className={`workspace ${mobilePanel ? `show-${mobilePanel}` : ''}`}>
        {mobilePanel && <button className="mobile-scrim" aria-label="Close panel" onClick={() => setMobilePanel(null)} />}
        <aside className="left-sidebar">
          <div className="sidebar-tabs">
            <button className={`side-tab ${activeTab === 'design' ? 'active' : ''}`} onClick={() => setActiveTab('design')}><Monitor size={16} /> Displays</button>
            <button className={`side-tab ${activeTab === 'code' ? 'active' : ''}`} onClick={() => setIsCodeOpen(true)}><FileCode2 size={16} /> Code</button>
          </div>
          <div className="sidebar-content">
            <div className="panel-heading">
              <div><h2>Library</h2><span>Choose a screen for the project</span></div>
              <button className="round-button" title="Custom display" onClick={() => setIsCustomOpen(true)}><Plus size={16} /></button>
            </div>
            <label className="search-field"><Search size={15} /><input ref={searchRef} placeholder="Model or controller…" value={search} onChange={(event) => setSearch(event.target.value)} /><span className="shortcut">{isMac ? '⌘ K' : 'Ctrl K'}</span></label>
            <div className="category-scroller">
              {categories.map((item) => <button key={item} className={`category-chip ${category === item ? 'selected' : ''}`} onClick={() => setCategory(item)}>{item === 'All' ? 'All' : item}</button>)}
            </div>
            <div className="display-list">
              {filteredDisplays.map((item) => <div key={item.id} className="display-card-wrap"><button className={`display-card ${display.id === item.id ? 'chosen' : ''}`} onClick={() => selectDisplay(item)}>
                <span className={`display-thumb ${item.color ? 'color-thumb' : ''} ${item.kind === 'E-Paper' ? 'epaper-thumb' : ''} ${item.kind === 'LED Matrix' ? 'matrix-thumb' : ''}`} style={{ aspectRatio: `${Math.max(1, item.width / item.height)}` }}>
                  {item.kind === 'LED Matrix' ? <span className="matrix-dots" /> : <span className="thumb-sample"><i /><i /><i /><b /></span>}
                  {item.color && item.kind !== 'LED Matrix' && <span className="thumb-colorbar" />}
                </span>
                <span className="display-info"><span className="display-title">{item.name}<span className="display-tag">{item.boardFamily ? 'BOARD' : item.kind}</span></span><span className="display-meta">{item.boardFamily ?? item.controller} <i /> {item.width} × {item.height}</span></span>
                {display.id === item.id && <Check className="display-check" size={16} />}
              </button>{item.id.startsWith('custom-') && <button className="display-delete" title={`Delete ${item.name}`} aria-label={`Delete custom display ${item.name}`} onClick={() => deleteCustomDisplay(item)}><X size={13} /></button>}</div>)}
              {filteredDisplays.length === 0 && <div className="empty-search">Nothing found.<br /><button onClick={() => setIsCustomOpen(true)}>Add a custom display</button></div>}
            </div>
            <button className="custom-display-link" onClick={() => setIsCustomOpen(true)}><Plus size={15} /> Set up a custom display</button>
          </div>
          <div className="sidebar-footer"><span className="tiny-led" /> Catalog is growing <span className="version">v{__APP_VERSION__}</span></div>
        </aside>

        <main className="editor">
          <div className="editor-toolbar">
            <div className="breadcrumb">
              <button className="panel-toggle panel-toggle-left" title="Display library" aria-pressed={mobilePanel === 'library'} onClick={() => setMobilePanel(mobilePanel === 'library' ? null : 'library')}><PanelLeft size={16} /></button>
              {__STATIC_DEMO__ ? <span>My projects</span> : <button className="crumb-link" title="Cloud projects" onClick={openAccount}>My projects</button>}<span className="crumb-separator">/</span><b>{project.name}</b>
            </div>
            <div className="toolbar-actions">
              <button className="icon-button" title="Undo (Ctrl+Z)" onClick={undo} disabled={history.length === 0}><Undo2 size={16} /></button>
              <button className="icon-button" title="Redo (Ctrl+Y)" onClick={redo} disabled={future.length === 0}><Redo2 size={16} /></button>
              <span className="toolbar-divider" />
              <button className={`icon-button ${grid ? 'pressed' : ''}`} title="Grid and snapping" aria-pressed={grid} onClick={() => setGrid(!grid)}><Grid2X2 size={16} /></button>
              <button className="icon-button" title={`Zoom out (${isMac ? '⌘' : 'Ctrl'} −)`} onClick={() => setZoom(clampZoom(zoom - .1))} disabled={zoom <= MIN_ZOOM}><ZoomOut size={16} /></button>
              <button className="zoom-value" title={`Fit to window (${isMac ? '⌘' : 'Ctrl'} 0)`} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
              <button className="icon-button" title={`Zoom in (${isMac ? '⌘' : 'Ctrl'} +)`} onClick={() => setZoom(clampZoom(zoom + .1))} disabled={zoom >= MAX_ZOOM}><ZoomIn size={16} /></button>
              <span className="toolbar-divider" />
              <button className="icon-button" title="Export SVG" onClick={exportSvg}><Image size={16} /></button>
              <button className="icon-button" title="Export PNG (1:1)" onClick={exportPng}><Download size={16} /></button>
              <button className="render-button" title="Render screens to PNG" onClick={openRender}><Camera size={14} /> <span>Render</span></button>
              <button className="panel-toggle panel-toggle-right" title="Properties and layers" aria-pressed={mobilePanel === 'properties'} onClick={() => setMobilePanel(mobilePanel === 'properties' ? null : 'properties')}><PanelRight size={16} /></button>
            </div>
          </div>

          <div className="canvas-area">
            <div className="canvas-caption"><span className="canvas-live"><span /> LIVE PREVIEW</span><span>{display.boardFamily ?? display.controller} <i /> {display.interface}</span></div>
            {(project.sourceBranchGroups?.length ?? 0) > 0 && <div className="source-state-controls">
              <span>SCREEN STATE</span>
              <div className="source-state-grid">
                {project.sourceBranchGroups?.map((group) => <label key={group.id}>{group.label}<select className="select-input" value={project.sourceBranchSelection?.[group.id] ?? 0} onChange={(event) => {
                  const sourceBranchSelection = { ...project.sourceBranchSelection }
                  group.parentPath?.forEach(({ id, choice }) => { sourceBranchSelection[id] = choice })
                  sourceBranchSelection[group.id] = Number(event.target.value)
                  updateProject({ ...project, sourceBranchSelection })
                  setSelectedId(null)
                }}>
                  {group.choices.map((choice, index) => <option key={index} value={index}>{choice}</option>)}
                </select></label>)}
              </div>
            </div>}
            <div className="canvas-stage" ref={canvasStageRef}>
              <div className="canvas-wrapper" style={{ width: `calc(min(100cqw, (100cqh - 40px) * ${project.width / project.height}) * ${zoom})` }}>
                <div className={`device-frame ${display.kind === 'OLED' ? 'device-oled' : ''} ${display.kind === 'E-Paper' ? 'device-paper' : ''}`} style={{ aspectRatio: `${project.width} / ${project.height}` }}>
                  <svg ref={svgRef} className="screen-canvas" viewBox={`0 0 ${project.width} ${project.height}`} preserveAspectRatio="none" onPointerMove={moveElement} onPointerUp={endDrag} onPointerCancel={endDrag} onPointerDown={() => setSelectedId(null)}>
                    <defs>
                      {!project.color && <filter id="mono-screen" x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
                        {/* Same on/off rule as the device render, so the editor shows what the panel can show. */}
                        <feColorMatrix type="matrix" values=".299 .587 .114 0 0  .299 .587 .114 0 0  .299 .587 .114 0 0  0 0 0 1 0" />
                        <feComponentTransfer>
                          <feFuncR type="discrete" tableValues={monoTable(display.kind, 0)} />
                          <feFuncG type="discrete" tableValues={monoTable(display.kind, 1)} />
                          <feFuncB type="discrete" tableValues={monoTable(display.kind, 2)} />
                        </feComponentTransfer>
                      </filter>}
                      {grid && <pattern id="grid" width={gridStep} height={gridStep} patternUnits="userSpaceOnUse"><path d={`M ${gridStep} 0 L 0 0 0 ${gridStep}`} fill="none" stroke={display.kind === 'E-Paper' ? '#00000014' : '#ffffff12'} strokeWidth=".25" /></pattern>}
                    </defs>
                    <g filter={project.color ? undefined : 'url(#mono-screen)'}>
                      <rect width={project.width} height={project.height} fill={display.kind === 'E-Paper' ? '#eeeae0' : project.color ? '#111310' : '#000000'} />
                      {visibleElements.map((item) => <g key={item.id} onPointerDown={(event) => beginDrag(event, item, 'move')} className={`canvas-element ${selectedId === item.id ? 'element-selected' : ''}`}>
                        {/* Filled shapes are drawn without an outline, exactly like the device and the generated code. */}
                        {item.kind === 'rect' && <rect x={item.x} y={item.y} width={item.width} height={item.height} rx={item.radius} fill={item.fill} stroke={item.fill === 'none' ? item.stroke : 'none'} strokeWidth={1} />}
                        {item.kind === 'circle' && <ellipse cx={item.x + item.width / 2} cy={item.y + item.height / 2} rx={item.width / 2} ry={item.height / 2} fill={item.fill} stroke={item.fill === 'none' ? item.stroke : 'none'} strokeWidth={1} />}
                        {item.kind === 'line' && (item.repeatOffsets ?? [0]).map((offset, index) => {
                          const x1 = item.x + (item.repeatAxis === 'x' ? offset : 0)
                          const y1 = item.y + (item.repeatAxis === 'y' ? offset : 0)
                          // Display libraries draw 1 px lines; the wide transparent copy only makes the line easier to grab.
                          return <g key={index}><line x1={x1} y1={y1} x2={x1 + item.width} y2={y1 + item.height} stroke={item.stroke} strokeWidth={1} strokeLinecap="square" /><line x1={x1} y1={y1} x2={x1 + item.width} y2={y1 + item.height} stroke="transparent" strokeWidth={5} /></g>
                        })}
                        {item.kind === 'image' && item.imageData && <image href={item.imageData} x={item.x} y={item.y} width={item.width} height={item.height} preserveAspectRatio="none" />}
                        {item.kind === 'text' && <text x={item.x} y={item.textBaseline ? item.y : item.y + item.fontSize} textAnchor={item.textAnchor} dominantBaseline={item.textBaseline} fill={item.fill} fontSize={item.fontSize} fontFamily={item.fontFamily} fontWeight={item.fontWeight} style={{ whiteSpace: 'pre' }}>{item.text}</text>}
                      </g>)}
                    </g>
                    {grid && <rect data-editor-grid="true" width={project.width} height={project.height} fill="url(#grid)" pointerEvents="none" />}
                    {selected && visibleElements.includes(selected) && (() => {
                      const bounds = elementBounds(selected)
                      const shift = anchorShift(selected)
                      const handleX = selected.x - shift.x + selected.width
                      const handleY = selected.y - shift.y + selected.height
                      const handle = Math.max(3, Math.min(6, Math.max(project.width, project.height) / 40))
                      return <g data-selection="true">
                        <rect className="selection-outline" x={bounds.left - .5} y={bounds.top - .5} width={Math.max(1, bounds.right - bounds.left) + 1} height={Math.max(1, bounds.bottom - bounds.top) + 1} fill="none" />
                        {!selected.repeatOffsets && <rect className="resize-handle" x={handleX - handle / 2} y={handleY - handle / 2} width={handle} height={handle} rx={handle / 4} onPointerDown={(event) => beginDrag(event, selected, 'resize')} />}
                      </g>
                    })()}
                  </svg>
                </div>
                <div className="device-caption"><span className="device-dot" /> {display.name} <span className="device-dims">{project.width} × {project.height} px</span></div>
              </div>
              <div className="canvas-side-note"><span className="side-note-line" /><span>1 px = 1 px</span></div>
            </div>
            <div className="canvas-bottom">
              <div className="canvas-status"><span className={`status-check ${offscreenElements || unsupportedCommands ? 'status-warning' : ''}`}>{offscreenElements || unsupportedCommands ? '!' : <Check size={11} />}</span><span>{offscreenElements ? `Off screen: ${offscreenElements}; ` : 'Screen is ready to export'}</span><span className="status-divider" /><span>{visibleElements.length} of {project.elements.length} objects</span>{unsupportedCommands && <><span className="status-divider" /><span title="Some source commands cannot be shown as objects yet">Not imported: {unsupportedCommands}</span></>}</div>
              <button className="preview-link" onClick={openRender}><Eye size={14} /> Render <ArrowUp size={12} className="up-right-icon" /></button>
            </div>
          </div>

          <div className="tool-dock">
            <span className="dock-label">ADD</span>
            <button className="dock-tool" onClick={() => addElement('text')}><Type size={16} /><span>Text</span></button>
            <span className="dock-separator" />
            <button className="dock-tool" onClick={() => addElement('rect')}><Square size={16} /><span>Box</span></button>
            <button className="dock-tool" onClick={addRoundedRectangle}><Square size={16} /><span>Rounded</span></button>
            <button className="dock-tool" onClick={() => addElement('circle')}><Circle size={16} /><span>Circle</span></button>
            <button className="dock-tool" onClick={() => addElement('line')}><Minus size={16} /><span>Line</span></button>
            <span className="dock-separator" />
            <button className="dock-tool" onClick={() => imageImportRef.current?.click()}><Image size={16} /><span>Image</span></button>
            <div className="dock-spacer" />
            <button className="dock-help" title="Replace the screen with the weather example (undo with Ctrl+Z)" onClick={() => {
              if (project.sourceCode && !window.confirm('Replace the imported screen with the weather example? The imported source stays attached; you can undo this.')) return
              updateProject({ ...project, elements: initialElements.map((item) => ({ ...item, id: crypto.randomUUID() })) })
              setSelectedId(null)
              setToast('Weather example loaded · undo with Ctrl+Z')
            }}><Sparkles size={15} /> Design ideas</button>
          </div>
        </main>

        <aside className="right-sidebar">
          <div className="right-tabs"><button className={`right-tab ${rightTab === 'properties' ? 'active' : ''}`} onClick={() => setRightTab('properties')}><Settings2 size={15} /> Properties</button><button className={`right-tab ${rightTab === 'layers' ? 'active' : ''}`} onClick={() => setRightTab('layers')}><Layers3 size={15} /> Layers <span className="layer-count">{project.elements.length}</span></button></div>
          <div className="properties-content">
            <div className="prop-section screen-overview">
              <div className="section-title"><span>DISPLAY</span><button className="more-button" title="Add a custom display" onClick={() => setIsCustomOpen(true)}><MoreHorizontal size={17} /></button></div>
              <div className="selected-display"><span className={`mini-screen ${display.color ? 'mini-color' : ''}`}><i /><i /><b /></span><div><b>{display.name}</b><span>{display.controller}</span></div><button className="tiny-chevron" title="Change display" onClick={() => { setActiveTab('design'); setMobilePanel('library'); searchRef.current?.focus() }}><ChevronDown size={14} /></button></div>
              <div className="spec-row"><span>Resolution</span><b>{project.width} × {project.height}</b></div>
              <div className="spec-row"><span>Interface</span><b>{display.interface}</b></div>
              <div className="spec-row"><span>Type</span><b>{display.kind}</b></div>
              {display.boardFamily && <div className="spec-row"><span>Board</span><b>{display.boardFamily}</b></div>}
            </div>
            {(project.sourceTopics?.length ?? 0) > 0 && <><div className="properties-divider" /><div className="prop-section">
              <div className="section-title"><span>MQTT TOPICS</span><i>({project.sourceTopics?.length})</i></div>
              {project.sourceTopics?.map(({ id, topic }) => <label className="field-label" key={id}><span>{id}</span><input className="text-input" value={topic} onChange={(event) => updateSourceTopic(id, event.target.value)} /></label>)}
              <p className="topic-hint">Screen variables with an MQTT topic: {project.sourceTopics?.length ?? 0}. Weather and other values without an MQTT source have no topic.</p>
            </div></>}
            <div className="properties-divider" />
            <div className="prop-section">
              <div className="section-title"><span>{rightTab === 'properties' && selected ? 'ELEMENT' : 'LAYERS'} <i>({project.elements.length})</i></span>{rightTab === 'properties' && selected && <button className="more-button" title="Duplicate element" onClick={duplicateSelected}><Copy size={14} /></button>}</div>
              {rightTab === 'properties' && selected ? <>
                <label className="field-label">Name<input className="text-input" value={selected.name} onChange={(event) => updateElement(selected.id, { name: event.target.value })} /></label>
                {selected.kind === 'text' && <label className="field-label">Content<input className="text-input" value={selected.text} onChange={(event) => updateElement(selected.id, { text: event.target.value })} /></label>}
                {selected.kind === 'text' && selected.dynamicVariables && selected.dynamicVariables.length > 0 && <div className="dynamic-settings">
                  <div className="dynamic-settings-title">DYNAMIC DATA</div>
                  {selected.dynamicVariables.map((id) => {
                    const topic = project.sourceTopics?.find((item) => item.id === id)?.topic
                    return <div className="dynamic-variable" key={id}><span>{id}</span><small>{topic ? `MQTT: ${topic}` : 'Not an MQTT source (for example a sensor or API)'}</small></div>
                  })}
                  <p>YAML topics are updated in the source on export. “…” in the preview marks a value that arrives while the device runs.</p>
                </div>}
                <div className="field-row"><label className="field-label">X<NumberInput value={selected.x} min={-2048} max={4096} onCommit={(x) => updateElement(selected.id, { x })} /></label><label className="field-label">Y<NumberInput value={selected.y} min={-2048} max={4096} onCommit={(y) => updateElement(selected.id, { y })} /></label></div>
                {selected.kind === 'line'
                  ? <div className="field-row"><label className="field-label" title="Horizontal distance to the end point; negative goes left">Length X<NumberInput value={selected.width} min={-4096} max={4096} onCommit={(width) => updateElement(selected.id, { width })} /></label><label className="field-label" title="Vertical distance to the end point; negative goes up">Length Y<NumberInput value={selected.height} min={-4096} max={4096} onCommit={(height) => updateElement(selected.id, { height })} /></label></div>
                  : <div className="field-row"><label className="field-label">Width<NumberInput value={selected.width} min={1} max={4096} onCommit={(width) => updateElement(selected.id, { width })} /></label><label className="field-label">Height<NumberInput value={selected.height} min={1} max={4096} onCommit={(height) => updateElement(selected.id, { height })} /></label></div>}
                <div className="align-row" role="group" aria-label="Align on screen">
                  <button title="Align left" onClick={() => alignSelected('left')}><AlignStartVertical size={14} /></button>
                  <button title="Center horizontally" onClick={() => alignSelected('center')}><AlignCenterVertical size={14} /></button>
                  <button title="Align right" onClick={() => alignSelected('right')}><AlignEndVertical size={14} /></button>
                  <button title="Align top" onClick={() => alignSelected('top')}><AlignStartHorizontal size={14} /></button>
                  <button title="Center vertically" onClick={() => alignSelected('middle')}><AlignCenterHorizontal size={14} /></button>
                  <button title="Align bottom" onClick={() => alignSelected('bottom')}><AlignEndHorizontal size={14} /></button>
                </div>
                {selected.kind === 'text' && <div className="field-row"><label className="field-label">Font size<NumberInput value={selected.fontSize} min={5} max={120} onCommit={(fontSize) => updateElement(selected.id, { fontSize })} /></label><label className="field-label">Weight<select className="select-input" value={selected.fontWeight} onChange={(event) => updateElement(selected.id, { fontWeight: event.target.value as CanvasElement['fontWeight'] })}><option value="normal">Regular</option><option value="bold">Bold</option></select></label></div>}
                {selected.kind === 'text' && <label className="field-label">Font family<select className="select-input" value={selected.fontFamily} onChange={(event) => updateElement(selected.id, { fontFamily: event.target.value })}><option value="monospace">Monospace</option><option value="Arial, sans-serif">Sans serif</option><option value="serif">Serif</option></select></label>}
                {selected.kind === 'rect' && <label className="field-label">Corner radius <span className="range-value">{selected.radius}px</span><input className="range-input" type="range" min="0" max={Math.min(30, Math.floor(Math.min(selected.width, selected.height) / 2))} value={selected.radius} onChange={(event) => updateElement(selected.id, { radius: Number(event.target.value) })} /></label>}
                {(selected.kind === 'rect' || selected.kind === 'circle') && <label className="custom-check outline-toggle"><input type="checkbox" checked={selected.fill === 'none'} onChange={(event) => updateElement(selected.id, event.target.checked
                  ? { fill: 'none', stroke: /^#[\da-f]{6}$/i.test(selected.fill) ? selected.fill : /^#[\da-f]{6}$/i.test(selected.stroke) ? selected.stroke : '#c3f36b' }
                  : { fill: /^#[\da-f]{6}$/i.test(selected.stroke) ? selected.stroke : '#c3f36b' })} /> Outline only</label>}
                {(selected.kind === 'rect' || selected.kind === 'circle') && selected.fill === 'none' ? <label className="field-label">Stroke color<div className="color-picker"><input type="color" value={/^#[\da-f]{6}$/i.test(selected.stroke) ? selected.stroke : '#ffffff'} onChange={(event) => updateElement(selected.id, { stroke: event.target.value })} /><span>{selected.stroke}</span></div></label>
                : selected.kind !== 'image' && <label className="field-label">{selected.kind === 'line' ? 'Line color' : 'Fill color'}<div className="color-picker"><input type="color" value={/^#[\da-f]{6}$/i.test(selected.kind === 'line' ? selected.stroke : selected.fill) ? selected.kind === 'line' ? selected.stroke : selected.fill : '#ffffff'} onChange={(event) => updateElement(selected.id, selected.kind === 'line' ? { stroke: event.target.value } : { fill: event.target.value })} /><span>{selected.kind === 'line' ? selected.stroke : selected.fill}</span></div></label>}
                <div className="layer-action-row">
                  <button title="Bring to front (Ctrl ])" onClick={() => moveLayer(1, true)}><ArrowUpToLine size={14} /></button>
                  <button title="Bring forward (])" onClick={() => moveLayer(1)}><ArrowUp size={14} /></button>
                  <button title="Send backward ([)" onClick={() => moveLayer(-1)}><ArrowDown size={14} /></button>
                  <button title="Send to back (Ctrl [)" onClick={() => moveLayer(-1, true)}><ArrowDownToLine size={14} /></button>
                  <button title="Duplicate (Ctrl D)" onClick={duplicateSelected}><Copy size={14} /></button>
                  <button className="delete-action" title="Delete (Del)" onClick={removeSelected}><X size={14} /></button>
                </div>
              </> : <div className="layers-list">{project.elements.length === 0 && <p className="layers-empty">The screen is empty. Add text or shapes from the bar under the canvas.</p>}{[...project.elements].reverse().map((item) => <button key={item.id} className={`layer-item ${selectedId === item.id ? 'selected-layer' : ''} ${isElementVisible(item, project.sourceBranchSelection) ? '' : 'hidden-layer'}`} title={isElementVisible(item, project.sourceBranchSelection) ? undefined : 'Not shown in the current screen state'} onClick={() => { setSelectedId(item.id); setRightTab('properties') }}><span className="layer-icon">{item.kind === 'text' ? <Type size={14} /> : item.kind === 'circle' ? <Circle size={14} /> : item.kind === 'line' ? <Minus size={14} /> : item.kind === 'image' ? <Image size={14} /> : <Square size={14} />}</span><span>{item.name}</span><span className="layer-visible" title="Select"><Eye size={13} /></span></button>)}</div>}
            </div>
            <div className="quick-export">
              <div className="quick-export-title"><Sparkles size={14} /> Ready to flash?</div>
              <p>Export code for the selected library and display.</p>
              <button className="quick-export-button" onClick={() => setIsCodeOpen(true)}>Open generator <Code2 size={14} /></button>
            </div>
          </div>
          <div className="right-footer"><span><span className={`green-dot ${offscreenElements ? 'warn-dot' : ''}`} /> {offscreenElements ? `${offscreenElements} off screen` : 'Ready to export'}</span><span className="footer-hint">{isMac ? '⌘' : 'Ctrl'} Z · {isMac ? '⌘' : 'Ctrl'} D · [ ]</span></div>
        </aside>
      </div>

      {isAccountOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !authBusy && !cloudBusy) setIsAccountOpen(false) }}>
        <section className="custom-modal account-modal" role="dialog" aria-modal="true" aria-labelledby="account-title">
          <div className="modal-heading">
            <div><span className="modal-kicker"><Cloud size={13} /> PIXELFORGE CLOUD</span><h2 id="account-title">{account ? 'Account and projects' : authMode === 'login' ? 'Sign in' : 'Create account'}</h2><p>Sync web projects across devices.</p></div>
            <button className="close-button" onClick={() => setIsAccountOpen(false)} disabled={authBusy || cloudBusy}><X size={18} /></button>
          </div>
          {account ? <>
            <div className="account-user"><span className="account-avatar"><UserRound size={16} /></span><div><b>{account.username}</b><small>Signed in</small></div><button className="button button-secondary" onClick={() => void logout()} disabled={authBusy}><LogOut size={14} /> Sign out</button></div>
            {isPasswordOpen ? <form className="account-form password-form" onSubmit={(event) => void submitPasswordChange(event)}>
              <input type="text" autoComplete="username" value={account.username} readOnly hidden />
              <label className="field-label">Current password<input className="text-input" type="password" autoComplete="current-password" maxLength={256} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required /></label>
              <label className="field-label">New password<input className="text-input" type="password" autoComplete="new-password" minLength={8} maxLength={256} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} required /></label>
              <div className="custom-actions"><button type="button" className="button button-secondary" onClick={() => { setIsPasswordOpen(false); setCurrentPassword(''); setNewPassword('') }} disabled={authBusy}>Cancel</button><button type="submit" className="button button-primary" disabled={authBusy}>{authBusy ? 'Please wait…' : 'Change password'}</button></div>
            </form> : <button className="account-mode-switch" onClick={() => { setIsPasswordOpen(true); setCloudError('') }}>Change password</button>}
            <div className="cloud-project-heading"><b>Cloud projects</b><button className="icon-button" title="Refresh list" onClick={() => void refreshCloudProjects()} disabled={cloudBusy}><RefreshCw size={14} /></button></div>
            <div className="cloud-project-list">
              {cloudProjects.map((item) => <div className="cloud-project-row" key={item.id}>
                <button className="cloud-project-open" onClick={() => void openCloudProject(item.id)} disabled={cloudBusy}><span className="cloud-project-icon"><Monitor size={15} /></span><span><b>{item.name}</b><small>Modified {new Date(item.updatedAt).toLocaleString()}</small></span><ChevronDown size={14} /></button>
                <button className="cloud-project-delete" title={`Delete ${item.name}`} onClick={() => void removeCloudProject(item)} disabled={cloudBusy}><X size={15} /></button>
              </div>)}
              {cloudProjects.length === 0 && <p className="cloud-empty">No saved projects yet. Click “Save web project” in the top bar.</p>}
            </div>
          </> : <>
            <form className="account-form" onSubmit={(event) => void submitAuth(event)}>
              <label className="field-label">Username<input className="text-input" autoComplete="username" minLength={3} maxLength={32} value={authUsername} onChange={(event) => setAuthUsername(event.target.value)} required /></label>
              <label className="field-label">Password<input className="text-input" type="password" autoComplete={authMode === 'login' ? 'current-password' : 'new-password'} minLength={8} maxLength={256} value={authPassword} onChange={(event) => setAuthPassword(event.target.value)} required /></label>
              <p className="account-hint">Passwords are stored as a cryptographic hash. Use a separate password for this site.</p>
              {cloudError && <p className="account-error" role="alert">{cloudError}</p>}
              <button className="button button-primary account-submit" type="submit" disabled={authBusy}>{authBusy ? 'Please wait…' : authMode === 'login' ? 'Sign in' : 'Create account'}</button>
            </form>
            {allowRegistration
              ? <button className="account-mode-switch" onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setCloudError('') }}>{authMode === 'login' ? 'No account? Create one' : 'Already have an account? Sign in'}</button>
              : <p className="account-hint">New accounts are disabled on this server.</p>}
          </>}
          {account && cloudError && <p className="account-error" role="alert">{cloudError}</p>}
          <div className="account-footer"><Save size={13} /> Web projects and source code export are separate features.</div>
        </section>
      </div>}

      {isRenderOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setIsRenderOpen(false) }}>
        <section className="render-modal" role="dialog" aria-modal="true" aria-labelledby="render-title">
          <div className="modal-heading"><div><span className="modal-kicker"><Camera size={13} /> SCREEN RENDER</span><h2 id="render-title">Render screens to PNG</h2><p>Pixel-accurate image of {display.boardFamily ?? display.name} · {project.width} × {project.height} px, drawn the way the device draws it.</p></div><button className="close-button" onClick={() => setIsRenderOpen(false)}><X size={18} /></button></div>
          <div className="render-controls">
            <label>Scale<select className="select-input" value={renderScale} onChange={(event) => setRenderScale(Number(event.target.value))}>
              <option value={0}>Auto ({autoScale(project.width, project.height)}×)</option>
              {[1, 2, 3, 4, 6, 8].map((scale) => <option key={scale} value={scale}>{scale}×</option>)}
            </select></label>
            <label className="render-toggle"><input type="checkbox" checked={renderBezel} onChange={(event) => setRenderBezel(event.target.checked)} /> Device bezel</label>
            <label className={`render-toggle ${renderStateCount > 1 ? '' : 'render-toggle-disabled'}`} title={renderStateCount > 1 ? 'Pages and conditional branches from the imported code' : 'Import code with pages or if/else screens to render every state'}><input type="checkbox" disabled={renderStateCount < 2} checked={renderAllStates && renderStateCount > 1} onChange={(event) => setRenderAllStates(event.target.checked)} /> All screen states{renderStateCount > 1 ? ` (${renderStateCount})` : ''}</label>
          </div>
          <div className="render-preview">
            {renderError ? <p className="render-error">{renderError}</p>
              : renderResult ? <img src={renderResult.url} alt={`Render of ${project.name}`} style={{ maxWidth: `min(100%, ${renderResult.width}px)` }} />
                : <span className="render-busy">Rendering…</span>}
          </div>
          <div className="modal-footer"><span className="code-ready"><span /> {renderResult ? `${renderResult.width} × ${renderResult.height} px PNG${renderResult.count > 1 ? ` · ${renderResult.count} states` : ''}` : 'Preparing render'}</span><div><button className="button button-secondary" onClick={() => setIsRenderOpen(false)}>Close</button><button className="button button-primary" disabled={!renderResult} onClick={downloadRender}><Download size={14} /> Download PNG</button></div></div>
        </section>
      </div>}
      {isCodeOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setIsCodeOpen(false) }}>
        <section className="code-modal" role="dialog" aria-modal="true" aria-labelledby="code-title">
          <div className="modal-heading"><div><span className="modal-kicker"><Sparkles size={13} /> PIXELFORGE CODEGEN</span><h2 id="code-title">Code for your display</h2><p>{display.controller} · {project.width} × {project.height} · {project.elements.length} objects</p></div><button className="close-button" onClick={() => setIsCodeOpen(false)}><X size={18} /></button></div>
          {project.sourceCode ? <div className="code-tabs"><span className="source-mode-label"><FileCode2 size={14} /> SOURCE {project.sourceFormat === 'esphome' ? 'ESPHOME YAML' : 'ARDUINO C++'}</span><button className="source-replace-button" onClick={() => { setIsCodeOpen(false); openSourceImport() }}>Replace source</button></div> : <div className="code-tabs"><button className={codeTarget === 'arduino' ? 'active' : ''} onClick={() => setCodeTarget('arduino')}><Code2 size={15} /> Arduino</button><button className={codeTarget === 'esphome' ? 'active' : ''} onClick={() => setCodeTarget('esphome')}><WifiIcon /> ESPHome</button><span className="code-tab-note">{codeTarget === 'arduino' ? display.library === 'u8g2' ? 'U8g2' : 'Arduino_GFX' : 'YAML · ESPHome'}</span></div>}
          {!generatedCode ? <div className="unsupported-notice"><span>!</span><div><b>There is no tested code template for this board yet</b><p>Layout and PNG/SVG export work. An imported source can be saved unchanged until a template for this bus and board is added.</p></div></div> : <>
            <div className="code-note"><span className="note-icon"><Sparkles size={14} /></span><span>{project.sourceCode ? 'Export keeps the uploaded file and replaces only the recognized drawing commands. Board setup, pins, sensors and the rest of the logic stay as they were.' : codeTarget === 'arduino' ? 'Add the library in the Arduino IDE. Check the pins and display initialization before uploading.' : 'Paste the snippet into your ESPHome configuration. The pins are an ESP32 example — check them before flashing.'}{project.sourceCode ? activeSourceWarnings.length > 0 && ` ${activeSourceWarnings.join(' ')}` : codeCaveats.length > 0 && ` ${codeCaveats.join(' ')}`}</span></div>
            <pre className="code-window"><code>{generatedCode}</code></pre>
            <div className="modal-footer"><span className="code-ready"><span /> {project.sourceCode ? 'Original source kept' : 'Code ready · check the pinout'}</span><div><button className="button button-secondary" onClick={() => void copyCode()}><Copy size={14} /> Copy</button><button className="button button-primary" onClick={codeDownload}><Download size={14} /> Download {project.sourceFormat === 'arduino' || !project.sourceFormat && codeTarget === 'arduino' ? '.ino' : '.yaml'}</button></div></div>
          </>}
        </section>
      </div>}

      {isSourceOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setIsSourceOpen(false) }}>
        <section className="source-modal" role="dialog" aria-modal="true" aria-labelledby="source-title">
          <div className="modal-heading"><div><span className="modal-kicker"><FileCode2 size={13} /> IMPORT EXISTING FIRMWARE</span><h2 id="source-title">Import existing code</h2><p>We recognize the screen, show the layout and keep the rest of your source.</p></div><button className="close-button" onClick={() => setIsSourceOpen(false)}><X size={18} /></button></div>
          <div className="source-controls"><label className="source-format">Format<select className="select-input" value={sourceDraftFormat} onChange={(event) => setSourceDraftFormat(event.target.value as 'arduino' | 'esphome')}><option value="arduino">Arduino / C++</option><option value="esphome">ESPHome YAML</option></select></label><button className="button button-secondary" onClick={() => sourceImportRef.current?.click()}><FolderOpen size={14} /> Upload file</button></div>
          <textarea className="source-editor" spellCheck={false} value={sourceDraft} onChange={(event) => setSourceDraft(event.target.value)} placeholder={'Paste your source here or upload an .ino / .cpp / .yaml file…\n\nCommon U8g2, TFT_eSPI, Adafruit_GFX / Arduino_GFX and ESPHome display lambda commands are supported.'} />
          <div className="source-hint"><span><Sparkles size={13} /> Safe import: unknown lines are kept unchanged.</span><span>{sourceDraft.length.toLocaleString('en-US')} characters</span></div>
          {sourceWarnings.length > 0 && <div className="source-warnings">{sourceWarnings.map((warning) => <p key={warning}>! {warning}</p>)}</div>}
          <div className="source-footer"><span>The file stays local in your browser.</span><div><button className="button button-secondary" onClick={() => setIsSourceOpen(false)}>Cancel</button><button className="button button-primary" onClick={applyImportedSource}><Eye size={14} /> Recognize screen</button></div></div>
        </section>
      </div>}

      {isCustomOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setIsCustomOpen(false) }}><form className="custom-modal" onSubmit={addCustomDisplay}>
        <div className="modal-heading"><div><span className="modal-kicker"><Monitor size={13} /> CUSTOM DISPLAY</span><h2>Custom display</h2><p>Set the screen parameters manually.</p></div><button type="button" className="close-button" onClick={() => setIsCustomOpen(false)}><X size={18} /></button></div>
        <label className="field-label">Name<input className="text-input" name="name" placeholder="For example, my screen" required /></label>
        <label className="field-label">Controller<input className="text-input" name="controller" placeholder="For example, ST7789" /></label>
        <div className="field-row"><label className="field-label">Width (px)<input className="number-input" name="width" type="number" min="8" max="2048" defaultValue="128" required /></label><label className="field-label">Height (px)<input className="number-input" name="height" type="number" min="8" max="2048" defaultValue="64" required /></label></div>
        <div className="field-row"><label className="field-label">Screen type<select className="select-input" name="kind" defaultValue="OLED"><option>OLED</option><option>TFT</option><option>E-Paper</option><option>LED Matrix</option></select></label><label className="custom-check"><input type="checkbox" name="color" /> Color display</label></div>
        <p className="custom-note">Custom displays support layout and image export. Code generation needs a supported controller template.</p>
        <div className="custom-actions"><button type="button" className="button button-secondary" onClick={() => setIsCustomOpen(false)}>Cancel</button><button className="button button-primary" type="submit"><Plus size={15} /> Create display</button></div>
      </form></div>}
      {toast && <div className="toast"><Check size={15} />{toast}</div>}
    </div>
  )
}

function FolderIcon() {
  return <FolderOpen size={15} />
}

function WifiIcon() {
  return <Wifi size={15} />
}

export default App
