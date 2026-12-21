interface Settings {
  destination:string
  folderName:string
  directoryName:string
  directoryKey?:string
  format:string
}
interface UI {
  view:string
  query:string
  width:number
  height:number
  maxWidth:number
  maxHeight:number
  type:string
  excludeAdLike:boolean
  onlySelected:boolean
  filtersOpen?:boolean
  helpOpen?:boolean
  scrollY:number
  focusAnchor:string
  saveScope:string
  failedBatchId:string|null
}
interface Candidate {
  mime?:string
  url:string
  width:number
  height:number
  alt:string
  source:string
  attribute:string
  groupId:string
  descriptor:string
  descriptorType:string
  descriptorValue:number
  type:string
  media:string
  isCurrent:boolean
  dimensionSource:string
  detectedFormat?:string
  occurrences?:Omit<Candidate,'url'|'occurrences'>[]
}
interface Submission {
  token:string
  url:string
  filename:string
  startedAt:number
  apiAcceptedId?:number
  eventAcceptedId?:number|null|'already-owned'
  apiPending?:boolean
}
interface Job {
  id:string
  logicalJobId:string
  url:string
  status:string
  filename:string
  actualFilename?:string
  error?:string
  bytesReceived?:number
  totalBytes?:number
  downloadId?:number
  downloadBinding?:Omit<Submission,'url'> & {id:number;url?:string;apiAccepted?:boolean}
  submission?:Submission
  transfer?:Partial<Attempt> & {deadline?:number;settledAt?:number;settlement?:string;acknowledgementUnknown?:boolean}
  resourceLease?:LeaseId
  chromeOutcomeKnown?:boolean
  acceptanceConflict?:boolean
  completionApplied?:boolean
  outcomeUnknown?:boolean
  typeKnown?:boolean
}
interface Batch extends Settings {
  id:string
  transferBudget?:TransferBudget
  instance?:string
}
interface RetiredOwner {owner:string; jobs?:string[]; blocked?:boolean}
interface Session {
  id:string
  tabId?:number
  workspaceTabId?:number
  url?:string
  title?:string
  revision:number
  selectionRevision:number
  ui:UI
  items:Candidate[]
  selectedItems:Candidate[]
  selectedURLs:string[]
  jobs:Job[]
  history?:Job[]
  notices:string[]
  closed?:boolean
  batch?:Batch
  saveSettings?:Settings
  pendingDirectoryKey?:string
  retiredImageOwners?:RetiredOwner[]
  imageContextGone?:boolean
  scanned:boolean
  sourceDocumentId?:string
  sourceEpoch?:number
}
type SessionInput = Partial<Omit<Session,'ui'>> & Pick<Session,'id'> & {ui?:unknown}
interface ScanRequest {
  id:string
  sessionId:string
  sourceEpoch:number
  workerInstance:string
  url?:string
  tabId:number
  workspaceTabId?:number
  documentId:string|null
  expectedCursor:string|null
  continuation:boolean
  deadline:number
  expired?:boolean
}
interface ScanSummary {
  scanId?:string|null
  cursor?:string|null
  retryCursor?:string|null
  hasMore?:boolean
  invalidated?:boolean
  workLimited?:boolean
  scanLimited?:boolean
  pendingContinuation?:boolean
  pendingCursor?:string
  addedURLs?:string[]
}
interface Session {
  scan?:ScanSummary|null
  scanRequest?:ScanRequest
  imageInstance?:string
}
interface Batch {
  owner:string
  transferPolicyLegacy?:boolean
  zipNext?:boolean
  sourceBatchId?:string
}
interface Job {
  zipShared?:boolean
  cancelReason?:string
  cancelRequested?:boolean
  mime?:string
  ownershipMismatch?:boolean
}
interface ManagedMessage extends SettleOptions {
  instance:string
  batchId:string
  jobId:string
  outcome:string
}
interface DownloadMatch {state:Session;job:Job}
interface SubmissionEntry extends DownloadMatch {
  url:string
  downloadId:number|null
  apiAcceptedId:number|null
  acceptedEventId:number|null
  timer:number|null
  timedOut:boolean
}
interface SourceFlight {id:string;sessionId:string;tabId:number;workerInstance:string;kind:string}
interface SessionStorageData {
  [key:`workspace:${string}`]: SessionInput|undefined
  'imagecrate.sourceFlights.v1'?: Record<string,SourceFlight>
  'imagecrate.imageResources.v1'?:ResourceLedger
}
