interface IntroState {
  version:number
  currentPage:number
  answers:{painPoint:string|null}
  completed:boolean
}
interface IntroOptions {
  dialog?:HTMLDialogElement|null
  storage?:Storage|null
  onComplete?:(result:Pick<IntroState,'answers'|'completed'> & {skipped:boolean})=>void
}
declare var __enableOnboardingInWebdriver:boolean|undefined
type PreviewController = ReturnType<typeof import('../extension/preview-loader.js').createPreviewController>
interface PreviewBinding {
  item:Candidate
  kind:string
  host?:PreviewHost
  button:HTMLButtonElement
  container:HTMLElement
  details:HTMLElement
  generation:number
  pending:boolean
  requesting:boolean
  visible:boolean
  needsPermission:boolean
  controller:AbortController|null
  handle:Awaited<ReturnType<PreviewController['load']>>|null
}
interface GalleryOptions {
  getState:()=>Session
  getSelected:()=>Set<string>
  onSelect:(urls:string[])=>Promise<unknown>
  onView:(patch:Partial<UI>)=>void
  onMeasure:(update:Pick<Candidate,'url'|'width'|'height'|'detectedFormat'>)=>void
  onRender:(items:Candidate[])=>void
  onError:(error:unknown)=>void
  status:(url:string)=>string
  previews:PreviewController
}
interface RangeControls {
  wrapId:keyof WorkspaceElements
  highlightId:keyof WorkspaceElements
  minThumbId:keyof WorkspaceElements
  maxThumbId:keyof WorkspaceElements
  minInputId:'width'|'height'
  maxInputId:'max-width'|'max-height'
  maxLimit?:number
}
type Settle = (outcome:string,outputBytes?:number)=>Promise<void>
