interface CollectOptions {
  dispose?:boolean
  cursor?:string|null
  scanId?:string|null
  maxSerializedBytes?:number
  workLimits?:Record<string,number>
}
interface ScanPage extends ScanSummary {
  items:Candidate[]
  notices:string[]
  sourceURL?:string
  capacityLimited?:boolean
  disposed?:boolean
  work?:Record<string,number>
}
interface Replay {
  requestCursor:string
  nextCursor?:string|null
  scanId:string
  capacityEmpty:boolean
  json:string
  expiresAt:number
  timer:number|null
}
interface CollectorRegistry {
  controller:ScanState|null
  replay:Replay|null
  groups:WeakMap<Element,string>
  nextGroup:number
}
interface SourceParser {
  text:string
  type:string
  attribute:string
  pos:number
  phase:string
  match:number
  start:number
  end:number
  quote:string
  depth:number
  escape:boolean
  invalid:boolean
  trailingCommas:number
  descriptorStart:number
  descriptorFirst:number|null
  descriptorEnd:number
}
interface ScanElement {element:Element; doc:Document}
interface ActiveElement {
  el:Element
  doc:Document
  image?:HTMLImageElement|null
  picture:Element|null
  base:string
  current:string|null
  stage:string
  index:number
  parser:SourceParser|null
  normalization:{raw:string; source:string; attribute:string; descriptor:string; remaining:number}|null
}
type Occurrence = Omit<Candidate,'url'|'occurrences'>
interface ScanState {
  scanId:string
  cursor:string|null
  expiresAt:number
  timer:number|null
  sourceURL?:string
  walkers:{walker:TreeWalker;doc:Document;root:Node}[]
  active:ActiveElement|null
  pending:{url:string;meta:Occurrence;done?:false}|null
  nextElement:ScanElement|null
  docs:Set<Document>
  roots:Set<Node>
  seen:Map<string,Candidate>
  seenJson:Map<string,string>
  seenBytes:number
  dataUrls:Set<string>
  dataBytes:number
  limits:Record<string,number>
  work:{chars:number;attempts:number;nodes:number}
}
