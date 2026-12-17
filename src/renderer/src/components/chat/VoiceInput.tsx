import { desktopCopy } from '@/lib/desktopCopy'
import { useEffect, useRef, useState } from 'react'
import { Mic, Square } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'

/**
 * Voice input for the composer.
 *
 * First choice: the browser SpeechRecognition API, streaming interim text
 * and appending the final transcript into the textarea. Electron's bundled
 * Chromium usually has no speech service behind it, so any recognition
 * error before a transcript arrives falls back automatically to
 * MediaRecorder: the clip is handed over as an audio attachment instead.
 */

interface SpeechRecognitionAlternativeLike {
  transcript: string
}
interface SpeechRecognitionResultLike {
  isFinal: boolean
  0: SpeechRecognitionAlternativeLike
}
interface SpeechRecognitionEventLike {
  resultIndex: number
  results: ArrayLike<SpeechRecognitionResultLike>
}
interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}

function speechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as Record<string, unknown>
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition
  return typeof ctor === 'function' ? (ctor as new () => SpeechRecognitionLike) : null
}

type VoiceState = 'idle' | 'recognizing' | 'recording'

export function VoiceInputButton({
  onTranscript,
  onAudioFile
}: {
  /** Append recognized text into the composer. */
  onTranscript: (text: string) => void
  /** Fallback: recorded clip as an audio attachment. */
  onAudioFile: (file: File) => void
}) {
  const [state, setState] = useState<VoiceState>('idle')
  const [status, setStatus] = useState('')
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const gotTranscriptRef = useRef(false)
  const stoppingRef = useRef(false)

  const cleanupStream = () => {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
  }

  useEffect(
    () => () => {
      stoppingRef.current = true
      recognitionRef.current?.abort()
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop()
      cleanupStream()
    },
    []
  )

  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : ''
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      const chunks: Blob[] = []
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data)
      }
      recorder.onstop = () => {
        cleanupStream()
        recorderRef.current = null
        setState('idle')
        if (stoppingRef.current) return
        const type = recorder.mimeType || 'audio/webm'
        const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm'
        const blob = new Blob(chunks, { type })
        if (blob.size === 0) {
          setStatus(desktopCopy('没录到声音，再试一次', 'Nothing was recorded, try again'))
          return
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
        onAudioFile(new File([blob], `voice-${stamp}.${ext}`, { type }))
        setStatus(
          desktopCopy(
            '语音已作为附件加入，点发送即可',
            'Voice clip added as an attachment, press send'
          )
        )
      }
      recorderRef.current = recorder
      recorder.start()
      setState('recording')
      setStatus(
        desktopCopy('录音中，再点一次结束', 'Recording, click again to stop')
      )
    } catch {
      setState('idle')
      setStatus(
        desktopCopy(
          '麦克风打不开，请检查系统麦克风权限',
          'Microphone unavailable, check system permission'
        )
      )
    }
  }

  const startRecognition = () => {
    const Ctor = speechRecognitionCtor()
    if (!Ctor) {
      void startRecording()
      return
    }
    const recognition = new Ctor()
    recognition.lang = 'zh-CN'
    recognition.interimResults = true
    recognition.continuous = true
    gotTranscriptRef.current = false
    recognition.onresult = (event) => {
      let interim = ''
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]!
        if (result.isFinal) {
          const text = result[0].transcript.trim()
          if (text) {
            gotTranscriptRef.current = true
            onTranscript(text)
          }
        } else {
          interim += result[0].transcript
        }
      }
      setStatus(
        interim ||
          desktopCopy('正在听，再点一次结束', 'Listening, click again to stop')
      )
    }
    recognition.onerror = (event) => {
      recognitionRef.current = null
      if (stoppingRef.current) return
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        // No speech service (typical in Electron): record audio instead.
        void startRecording()
        return
      }
      if (!gotTranscriptRef.current && event.error !== 'aborted') {
        void startRecording()
        return
      }
      setState('idle')
      setStatus('')
    }
    recognition.onend = () => {
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null
        setState((prev) => (prev === 'recognizing' ? 'idle' : prev))
        setStatus((prev) => (gotTranscriptRef.current ? '' : prev))
      }
    }
    recognitionRef.current = recognition
    try {
      recognition.start()
      setState('recognizing')
      setStatus(desktopCopy('正在听，再点一次结束', 'Listening, click again to stop'))
    } catch {
      recognitionRef.current = null
      void startRecording()
    }
  }

  const toggle = () => {
    if (state === 'recognizing') {
      recognitionRef.current?.stop()
      setState('idle')
      setStatus('')
      return
    }
    if (state === 'recording') {
      recorderRef.current?.stop()
      return
    }
    setStatus('')
    startRecognition()
  }

  const active = state !== 'idle'
  return (
    <>
      <IconButton
        label={
          active
            ? desktopCopy('停止语音输入', 'Stop voice input')
            : desktopCopy('语音输入', 'Voice input')
        }
        active={active}
        onClick={toggle}
        className={cn(active && 'animate-pulse text-status-error hover:text-status-error')}
      >
        {active ? <Square /> : <Mic />}
      </IconButton>
      {status && (
        <span
          role="status"
          className="pointer-events-none absolute -top-6 left-2 max-w-full truncate text-[11px] text-ink-muted"
        >
          {status}
        </span>
      )}
    </>
  )
}
