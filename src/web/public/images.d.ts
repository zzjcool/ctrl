export const IMAGE_TYPES: string[]
export const IMAGE_MAX_BYTES: number
export const FILE_MAX_BYTES: number
export const VIDEO_MAX_BYTES: number
export const IMAGE_EXTENSIONS: string[]
export const VIDEO_EXTENSIONS: string[]
export const VIDEO_TYPES: string[]
export const UNSUPPORTED_VIDEO_EXTENSIONS: string[]
export const TEXT_EXTENSIONS: string[]
export const BINARY_EXTENSIONS: string[]
export const AUDIO_EXTENSIONS: string[]
export const BLOCKED_EXTENSIONS: string[]
export const EXECUTABLE_EXTENSIONS: string[]
export const SERVABLE_EXTENSIONS: string[]
export const ATTACHMENT_MARKER: RegExp
export const ATTACHMENT_ACCEPT: string
export const MEDIA_NAME: RegExp
export function bareExtension(name: unknown): string
export function attachmentKind(extension: unknown): "image" | "video" | "text" | "binary"
export function fileKind(file: { name?: string; type?: string } | null | undefined): "image" | "video" | "text" | "binary"
export function attachmentMaxBytes(kind: unknown): number
export function uploadPrecheckBytes(file: { name?: string; type?: string } | null | undefined): number
export function rememberAttachment(path: unknown, bytes: unknown): void
export function attachmentBytes(path: unknown): number | undefined
export function rememberAttachmentMeta(path: unknown, meta?: unknown, height?: unknown): void
export function rememberAttachmentName(path: unknown, originalName?: unknown, displayName?: unknown): void
export function rememberAttachmentNames(source: unknown): void
export function attachmentNameInfo(path: unknown): { originalName: string; displayName: string } | undefined
export function attachmentDisplayName(file: unknown): string
export function attachmentOriginalName(file: unknown): string
export function attachmentMeta(path: unknown): { width: number; height: number } | undefined
export function mediaName(file: unknown): string
export function mediaUrl(file: unknown): string
export function imageName(file: unknown): string
export function videoName(file: unknown): string
export function previewKind(file: unknown): "" | "image" | "video" | "text" | "html" | "pdf"
export function attachmentPreviewUrl(file: unknown): string
export function previewTarget(file: unknown): { kind: "image" | "video" | "text" | "html" | "pdf"; url: string; image: boolean } | null
export function splitImageMarkers(text: unknown): { text: string; images: string[] }
export function isImageType(type: unknown): boolean
export function isVideoType(type: unknown): boolean
export function attachmentRejectReason(file: { name?: string; type?: string } | null | undefined): string
export function fitImageBox(link: unknown, meta: unknown): void
