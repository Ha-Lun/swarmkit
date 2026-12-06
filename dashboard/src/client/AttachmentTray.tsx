// Thumbnail tray, attach (paperclip) button and drag-drop wrapper for pending images and files.
import { useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import { filesFromDrop } from './attachments';
import type { PendingFile, PendingImage } from './attachments';
import { CloseIcon, FileIcon, PaperclipIcon, UploadIcon } from './icons';
import './attachments.css';

interface TrayProps {
  items: PendingImage[];
  /** Pending general files; optional so existing callers keep compiling (wiring follows). */
  files?: PendingFile[];
  onRemove: (id: string) => void;
  onRemoveFile?: (id: string) => void;
}

/** Human byte size for a file chip, e.g. `1.2 MB`. */
export function humanSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Upper-case extension for the chip badge (`report.pdf` -> `PDF`); empty when there is none. */
function fileExt(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1, dot + 5).toUpperCase();
}

/** Row of 56px thumbnails and file chips with a remove button each; nothing when empty. */
export function AttachmentTray({ items, files = [], onRemove, onRemoveFile }: TrayProps) {
  if (items.length === 0 && files.length === 0) return null;
  return (
    <div className="attach-tray" role="list" aria-label="Attachments">
      {items.map((item, i) => (
        <div className="attach-thumb" role="listitem" key={item.id}>
          <img src={item.previewUrl} alt={item.name || `Attached image ${i + 1}`} />
          <button
            type="button"
            className="attach-remove"
            aria-label={`Remove image ${i + 1}`}
            title={`Remove image ${i + 1}`}
            onClick={() => onRemove(item.id)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      ))}
      {files.map((file) => (
        <div className="attach-file" role="listitem" key={file.id} title={file.name}>
          <span aria-hidden="true" className="attach-file-badge">
            {fileExt(file.name) || <FileIcon size={16} />}
          </span>
          <span className="attach-file-meta">
            <span className="attach-file-name">{file.name}</span>
            <span className="attach-file-size">{humanSize(file.size)}</span>
          </span>
          <button
            type="button"
            className="attach-remove"
            aria-label={`Remove ${file.name}`}
            title={`Remove ${file.name}`}
            onClick={() => onRemoveFile?.(file.id)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

interface ButtonProps {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
}

/** Paperclip button opening a hidden file input (any file, up to the combined cap). */
export function AttachButton({ onFiles, disabled }: ButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        aria-label="Attach files"
        title="Attach files (images, PDFs, text… up to 6)"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        <PaperclipIcon size={16} />
        <span aria-hidden="true" className="attach-btn-label">Attach</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        className="sr-only"
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = '';
          if (files.length > 0) onFiles(files);
        }}
      />
    </>
  );
}

interface DropProps {
  onFiles: (files: File[]) => void;
  className?: string;
  children: ReactNode;
}

/** Shows a drop overlay while a drag hovers and forwards drops to onFiles. */
export function AttachDropzone({ onFiles, className, children }: DropProps) {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);

  const onDragEnter = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    depth.current += 1;
    setDragging(true);
  };
  const onDragLeave = (e: DragEvent) => {
    e.preventDefault();
    depth.current = Math.max(0, depth.current - 1);
    if (depth.current === 0) setDragging(false);
  };
  const onDragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    depth.current = 0;
    setDragging(false);
    const files = filesFromDrop(e);
    if (files.length > 0) onFiles(files);
  };

  return (
    <div
      className={['attach-drop', dragging ? 'is-dragging' : '', className ?? ''].filter(Boolean).join(' ')}
      onDragEnter={onDragEnter}
      onDragLeave={onDragLeave}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      {children}
      {dragging && (
        <div className="attach-drop-overlay" aria-hidden="true">
          <UploadIcon size={16} />
          <span>Drop files to attach</span>
        </div>
      )}
    </div>
  );
}
