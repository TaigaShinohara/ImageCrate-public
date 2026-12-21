interface TimingOptions {
  signal?: AbortSignal
  deadline?: number
  timeoutMs?: number
  idleTimeoutMs?: number
  now?: () => number
}
type MediaOperation = ReturnType<typeof import('../extension/media-reader.js').createMediaOperation>
interface ProgressInfo { bytesReceived: number; totalBytes: number }
interface ReadOptions extends TimingOptions {
  operation?: MediaOperation
  fetchImpl?: typeof fetch
  credentials?: RequestCredentials
  maxBytes?: number
  maxEmptyChunks?: number
  onProgress?: (progress: ProgressInfo) => void
  onBytes?: (progress: ProgressInfo & {chunkBytes: number}) => void | Promise<void>
}
interface ImageLimits { maxBytes?: number; maxDimension?: number; maxPixels?: number }
interface ImageExtras {
  orientation?: number
  frameCount?: number
  profileRange?: number[]
  decodeRanges?: number[][]
  embeddedImages?: number
  viewBox?: readonly number[]
  svgRects?: readonly {x:number; y:number; width:number; height:number; fill:string; opacity:number}[]
}
type Metadata = ReturnType<typeof import('../extension/image-metadata.js').inspectImageMetadata>
interface EncodeOptions {
  format?: 'jpg' | 'png' | 'webp'
  maxDimension?: number
  sourceMaxDimension?: number
  quality?: number
  maxInputBytes?: number
  maxOutputBytes?: number
}
type Coordinator = ReturnType<typeof import('../extension/image-decoder.js').createImageResourceCoordinator>
type Lease = Awaited<ReturnType<Coordinator['reserve']>>
interface DecodeOptions extends EncodeOptions, TimingOptions {
  ownerId?: string
  sourceReservation?: Lease
  coordinator?: Coordinator
  locks?: LockManager
  workerFactory?: () => Worker
}
interface ConvertOptions extends ReadOptions, Omit<DecodeOptions,'format'> {
  knownWidth?: number
  knownHeight?: number
  inspectImpl?: typeof import('../extension/image-metadata.js').inspectImage
  decodeImpl?: typeof import('../extension/image-decoder.js').decodeStaticImage
}
type Rendered = Awaited<ReturnType<typeof import('../extension/image-decode-worker.js').renderStaticImage>>
type Decoded = Awaited<ReturnType<typeof import('../extension/image-decoder.js').decodeStaticImage>>
type Converted = Blob & {sourceBytes:number; resourceLease:LeaseId; releaseResources:()=>Promise<void>|undefined}
interface LeaseId {id:string; owner:string}
type ShareResult = {bytes:number} & (
  | {method:'share'; ok:boolean; aborted?:boolean; needsGesture?:boolean; release?:never}
  | {method:'download'; ok:true; release:()=>void; aborted?:never}
)
declare const WorkerGlobalScope: {readonly prototype: object; new():object}

interface ReserveOptions {
  attemptId?:string
  logicalJobId?:string
  maxBytes?:number
  maxOutputBytes?:number
  now?:number
}
interface SettleOptions {
  attemptId?:string
  bytesReceived?:number
  outcome?:string
  outputBytes?:number
  outputUnknown?:boolean
}
interface Attempt {
  logicalJobId:string
  maxBytes:number
  maxOutputBytes:number
  bytesReceived:number
  startedAt:number
  status:string
  chargedBytes?:number
  chargedOutputBytes?:number
  outputBytes?:number
  outputUnknown?:boolean
  outcomeUnknown?:boolean
  usageUnknown?:boolean
}
interface TransferBudget {
  version:number
  startedAt:number
  deadline:number
  maxBytes:number
  maxOutputBytes:number
  maxAttempts:number
  reservedBytes:number
  reservedOutputBytes:number
  consumedBytes:number
  outputBytes:number
  attempts:Record<string,Attempt>
  logicalAttempts:Record<string,number>
}
type Amounts = Record<string, number>
type ResourceLedger = Record<string, {owner:string} & Partial<Record<keyof typeof import('../extension/image-decoder.js').IMAGE_RESOURCE_LIMITS,number>>>
type PreviewHost = {key:string;label:string} & ({isEmbedded:true;pattern:null}|{isEmbedded:false;pattern:string})
interface PreviewOptions extends Pick<ConvertOptions,'coordinator'|'ownerId'|'fetchImpl'|'inspectImpl'|'decodeImpl'> {
  permissions?:typeof chrome.permissions
  sourceAccess?:(url:string)=>Promise<boolean>
  sendCredentials?:(url:string)=>boolean
  readerImpl?:typeof import('../extension/media-reader.js').readMediaBlob
  onInvalidate?:(host:string)=>void
  createObjectURL?:(blob:Blob)=>string
  revokeObjectURL?:(url:string)=>void
}
interface PreviewEntry {
  key:string
  host:PreviewHost
  source:Blob|null
  output:Blob|null
  result:Decoded|null
  metadata:Metadata|null
  generation:number
  encodedBytes:number
  displayBytes:number
  refs:number
  dropped:boolean
  url:string
  reservations:Lease[]
}
interface PreviewJob {
  key:string
  url:string
  host:PreviewHost
  kind:string
  generation:number
  deadline:number
  epoch:number
  controller:AbortController
  consumers:number
  completed:boolean
  slotReleased?:Promise<unknown>
  promise:Promise<PreviewEntry>
  resolve:(entry:PreviewEntry)=>void
  reject:(error:unknown)=>void
}
interface WriteOptions extends ReadOptions { cleanupGraceMs?:number; authorize?:()=>Promise<unknown> }
interface WriteContext { cleanup?:Promise<void> }
interface FileEntry { name:string; handle:FileSystemFileHandle }
type FileIO = <T>(promise:Promise<T>,stage:string)=>Promise<T>
interface FileSystemDirectoryHandle {
  queryPermission(options:{mode:'readwrite'}):Promise<PermissionState>
  requestPermission(options:{mode:'readwrite'}):Promise<PermissionState>
}
interface Window {
  showDirectoryPicker(options:{mode:'readwrite';id?:string;startIn?:FileSystemHandle|string}):Promise<FileSystemDirectoryHandle>
}
