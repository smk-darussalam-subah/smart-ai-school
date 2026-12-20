'use client';

// ModulAjarForm — Modul Ajar Kurikulum Merdeka LENGKAP (sesuai mockup modul-ajar-form.html).
// Wizard 11-langkah dengan sidebar navigation, AI Generate, timeline
// Kegiatan (Pendahuluan/Inti/Penutup), asesmen terstruktur (Diagnostik/Formatif/Sumatif),
// Lampiran, Rekap & Download. Data tersimpan di Rpp.body (JSON); identitas di kolom top-level.

import { useEffect, useState, useTransition, useRef } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import {
  Loader2, Save, Send, AlertTriangle, Plus, Trash2, Sparkles, Info, Target, Route,
  Users, Package, Layers, ClipboardCheck, TrendingUp, Lightbulb, Paperclip,
  FileCheck, ChevronLeft, ChevronRight, CheckCircle, RefreshCw,
} from 'lucide-react';
import clsx from 'clsx';
import type { RppItem, ModulAjarBody, AtpItem, KegiatanItem } from './guru-types';
import { createRpp, updateRpp, submitRpp, aiGenerateRppStep } from '../actions';
import { getDraftWriteTarget, readCreatedRpp } from './modul-ajar-draft-state';
import {
  clearModulAjarRecovery, isRetiredWebVersion, storeModulAjarRecovery, type ModulAjarRecovery,
} from './modul-ajar-recovery';
import {
  AI_STEP_SECTION,
  createAiSingleFlightGuard,
  deriveAiButtonState,
  mapAiErrorToTeacherCopy,
  runContainedAiSectionFlow,
  type AiSection,
} from './modul-ajar-ai-containment';
import { profileOptionsWithSavedValues, resolveProfileFramework } from './modul-ajar-profile';

interface Props {
  open: boolean;
  onClose: () => void;
  subjects: string[];
  classes: { id: string; name: string }[];
  academicYear: string;
  semester: number;
  editing: RppItem | null;
  viewerId?: string;
  recovery?: ModulAjarRecovery | null;
  recoveryReadOnly?: boolean;
  /** Pre-select mapel saat create baru (dipakai session flow step "Buka Modul Ajar"). */
  defaultSubject?: string;
  defaultClassId?: string;
  onDraftCreated?: (draft: RppItem) => void;
}

const FIELD = 'w-full rounded-xl border border-[#e6efea] bg-white px-3 py-2 text-[13px] text-[#0f2e25] outline-none focus:border-emerald-400';
const LBL = 'mb-1 block text-[11px] font-bold uppercase tracking-wide text-[#6b8079]';

const MODELS = ['Project-Based Learning (PjBL)', 'Problem-Based Learning (PBL)', 'Discovery Learning', 'Inquiry Learning', 'Diferensiasi'];

const makeSteps = (profileLabel: string) => [
  { n: 1, label: 'Identitas Modul', icon: Info, req: true },
  { n: 2, label: 'Capaian & Tujuan', icon: Target, req: true },
  { n: 3, label: 'Alur Tujuan (ATP)', icon: Route, req: false },
  { n: 4, label: profileLabel, icon: Users, req: false },
  { n: 5, label: 'Sarana & Target Siswa', icon: Package, req: false },
  { n: 6, label: 'Kegiatan Pembelajaran', icon: Layers, req: true },
  { n: 7, label: 'Asesmen', icon: ClipboardCheck, req: true },
  { n: 8, label: 'Pengayaan & Remedial', icon: TrendingUp, req: false },
  { n: 9, label: 'Refleksi', icon: Lightbulb, req: false },
  { n: 10, label: 'Lampiran', icon: Paperclip, req: false },
  { n: 11, label: 'Rekap', icon: FileCheck, req: false },
];

const num = (s: string): number | null => (s.trim() === '' ? null : Number(s));

export default function ModulAjarForm({
  open, onClose, subjects, classes, academicYear, semester, editing, viewerId,
  recovery, recoveryReadOnly = false, defaultSubject, defaultClassId, onDraftCreated,
}: Props) {
  const [currentRppId, setCurrentRppId] = useState<string | null>(editing?.id ?? null);
  const [subject, setSubject] = useState(recovery?.subject ?? editing?.subject ?? defaultSubject ?? '');
  const [classId, setClassId] = useState(recovery?.classId ?? editing?.classId ?? defaultClassId ?? '');
  const [title, setTitle] = useState(recovery?.title ?? editing?.title ?? '');
  const [body, setBody] = useState<ModulAjarBody>(recovery?.body ?? editing?.body ?? {});
  const [err, setErr] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [step, setStep] = useState(recovery?.step ?? 1);
  const [toast, setToast] = useState<{ message: string; tone: 'info' | 'success' | 'error' } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [retired, setRetired] = useState<'offer' | 'stay' | null>(null);
  const [transferFailed, setTransferFailed] = useState(false);
  const [versionConflict, setVersionConflict] = useState<'save' | 'submit' | null>(null);
  const stayRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const saveLock = useRef(false);
  const createRequestId = useRef(recovery?.requestId);
  const lastWrite = useRef<{ id: string; updatedAt: string | null } | null>(null);
  const writeBlocked = Boolean(retired || recoveryReadOnly || versionConflict);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // W3-3: Dirty/saved state kini jujur. State badge:
  //   'dirty'  → belum tersimpan ke server (perubahan lokal)
  //   'saving' → request server save sedang berjalan
  //   'saved'  → server telah konfirmasi tersimpan
  //   'error'  → upaya simpan gagal
  const [saving, setSaving] = useState(false);
  const [savedVersion, setSavedVersion] = useState<'dirty' | 'saving' | 'saved' | 'error'>(
    editing && !recovery ? 'saved' : 'dirty',
  );
  const [activeAiStep, setActiveAiStep] = useState<number | null>(null);
  const [aiPhase, setAiPhase] = useState<'idle' | 'saving' | 'preparing' | 'checking' | 'ready'>('idle');
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const aiRequestGuard = useRef(createAiSingleFlightGuard()).current;
  const profileFramework = resolveProfileFramework(academicYear);
  const profileOptions = profileOptionsWithSavedValues(academicYear, body.profilDimensi);
  const steps = makeSteps(profileFramework.label);

  useEffect(() => {
    setCurrentRppId(editing?.id ?? null);
  }, [editing?.id]);

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  useEffect(() => {
    if (retired === 'offer' && !pending && !saving) stayRef.current?.focus();
  }, [retired, pending, saving]);

  const showToast = (message: string, tone: 'info' | 'success' | 'error' = 'info') => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ message, tone });
    toastTimer.current = setTimeout(() => setToast(null), 2800);
  };

  const stay = () => {
    setRetired('stay');
    goStep(1);
    window.requestAnimationFrame(() => titleRef.current?.focus());
  };

  const openLatest = () => {
    const target = lastWrite.current ?? (editing
      ? { id: editing.id, updatedAt: editing.updatedAt ?? null }
      : currentRppId ? { id: currentRppId, updatedAt: null } : null);
    if (!viewerId || !storeModulAjarRecovery({ viewerId, academicYear, semester },
      { target, requestId: createRequestId.current, subject, classId, title, body, step })) {
      setTransferFailed(true);
      return;
    }
    const query = new URLSearchParams({ view: 'module-authoring', resumeModulAjar: '1', academicYear, semester: String(semester) });
    window.location.replace(`/dashboard/akademik?${query}`);
  };

  const handleSaveError = (error: unknown) => {
    setSavedVersion('error');
    if (isRetiredWebVersion(error)) {
      setToast(null);
      setErr(null);
      setRetired('offer');
      return;
    }
    const message = 'Simpan belum terkonfirmasi. Periksa daftar Modul Ajar sebelum mencoba lagi.';
    setErr(message);
    showToast(message, 'error');
  };

  const editDraft = (id: string, data: Parameters<typeof updateRpp>[1]) => {
    const expectedUpdatedAt = lastWrite.current?.updatedAt ?? editing?.updatedAt;
    return updateRpp(id, { ...data, expectedUpdatedAt });
  };

  const createDraft = async (data: Parameters<typeof createRpp>[0]): ReturnType<typeof createRpp> => {
    const requestId = createRequestId.current ?? crypto.randomUUID();
    createRequestId.current = requestId;
    if (recovery && !storeModulAjarRecovery(
      { viewerId: recovery.viewerId, academicYear, semester },
      { target: null, requestId, subject, classId, title, body, step },
    )) {
      return { success: false, error: 'Salinan pemulihan belum bisa disimpan di tab ini. Salin isian sebelum melanjutkan.' };
    }
    return createRpp({ ...data, requestId });
  };

  const showVersionConflict = (result: Awaited<ReturnType<typeof updateRpp>>, action: 'save' | 'submit' = 'save') => {
    if (result.success || result.errorCode !== 'RPP_VERSION_CONFLICT') return false;
    setSavedVersion('error');
    setToast(null);
    setErr(null);
    setVersionConflict(action);
    return true;
  };

  const rememberWrite = (res: Awaited<ReturnType<typeof createRpp>>) => {
    const saved = readCreatedRpp<RppItem>(res);
    if (!saved) return null;
    lastWrite.current = { id: saved.id, updatedAt: saved.updatedAt ?? null };
    if (recovery) clearModulAjarRecovery();
    return saved;
  };
  const markDirty = () => {
    if (savedVersion !== 'saving') setSavedVersion('dirty');
  };
  const set = <K extends keyof ModulAjarBody>(k: K, v: ModulAjarBody[K]) => {
    setBody((b) => ({ ...b, [k]: v }));
    // W3-3: setiap perubahan lokal menandai state sebagai dirty (belum disimpan).
    markDirty();
  };
  const toggleDimensi = (d: string) => {
    const cur = body.profilDimensi ?? [];
    set('profilDimensi', cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d]);
  };

  // List TP
  const tp = body.tp ?? [];
  const setTp = (i: number, v: string) => set('tp', tp.map((x, j) => (j === i ? v : x)));
  const addTp = () => set('tp', [...tp, '']);
  const delTp = (i: number) => set('tp', tp.filter((_, j) => j !== i));

  // List ATP
  const atp = body.atp ?? [];
  const setAtp = (i: number, patch: Partial<AtpItem>) => set('atp', atp.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const addAtp = () => set('atp', [...atp, {}]);
  const delAtp = (i: number) => set('atp', atp.filter((_, j) => j !== i));

  // List Kegiatan
  const keg = body.kegiatan ?? [];
  const setKeg = (i: number, patch: Partial<KegiatanItem>) => set('kegiatan', keg.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const addKeg = () => set('kegiatan', [...keg, {}]);
  const delKeg = (i: number) => set('kegiatan', keg.filter((_, j) => j !== i));

  const goStep = (n: number) => {
    setStep(n);
    contentRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const cleanedBody = (): ModulAjarBody => {
    const cleanTp = tp.map((x) => x.trim()).filter(Boolean);
    const cleanAtp = atp.filter((x) => (x.tpRef ?? '').trim() || (x.indikator ?? '').trim());
    const cleanKeg = keg.filter((x) =>
      (x.pertemuan ?? '').trim() || (x.pendahuluan ?? '').trim() ||
      (x.inti ?? '').trim() || (x.penutup ?? '').trim() || (x.deskripsi ?? '').trim(),
    );
    return {
      ...body,
      tp: cleanTp.length ? cleanTp : undefined,
      atp: cleanAtp.length ? cleanAtp : undefined,
      kegiatan: cleanKeg.length ? cleanKeg : undefined,
      profilDimensi: body.profilDimensi?.length ? body.profilDimensi : undefined,
    };
  };

  const persistDraftForAi = async (): Promise<string> => {
    if (writeBlocked) throw new Error('Simpan melalui versi aplikasi terbaru.');
    setErr(null);
    if (!subject) throw new Error('Pilih mapel terlebih dahulu.');
    if (title.trim().length < 3) throw new Error('Judul minimal 3 karakter.');
    if (!academicYear) throw new Error('Tahun ajaran aktif belum tersedia - hubungi admin.');

    const target = getDraftWriteTarget(currentRppId, editing?.id);
    if (target.kind === 'update' && savedVersion === 'saved') {
      return target.id;
    }

    setSaving(true);
    setSavedVersion('saving');
    setAiPhase('saving');
    try {
      const cleaned = cleanedBody();
      const res = target.kind === 'update'
        ? await editDraft(target.id, { subject, title, classId: classId || null, body: cleaned })
        : await createDraft({
          subject,
          title,
          classId: classId || undefined,
          body: cleaned,
          academicYear,
          semester,
          submit: false,
        });

      if (!res.success) {
        showVersionConflict(res);
        setSavedVersion('error');
        throw new Error(res.error ?? 'Gagal menyimpan draft.');
      }

      rememberWrite(res);
      if (target.kind === 'create') {
        const createdDraft = readCreatedRpp<RppItem>(res);
        if (!createdDraft) {
          setSavedVersion('error');
          throw new Error('Draft tersimpan, tetapi ID Modul Ajar tidak terbaca.');
        }
        setCurrentRppId(createdDraft.id);
        onDraftCreated?.(createdDraft);
        setSavedVersion('saved');
        return createdDraft.id;
      }

      setSavedVersion('saved');
      return target.id;
    } catch (error) {
      if (isRetiredWebVersion(error)) handleSaveError(error);
      else setSavedVersion('error');
      throw error;
    } finally {
      setSaving(false);
    }
  };

  const applyAiPatch = (patch: Partial<ModulAjarBody>) => {
    const entries = Object.entries(patch) as Array<[keyof ModulAjarBody, ModulAjarBody[keyof ModulAjarBody]]>;
    for (const [key, value] of entries) {
      set(key, value);
    }
  };

  const aiGenerate = (stepNum: number) => {
    const section = AI_STEP_SECTION[stepNum];
    if (!section) {
      showToast('Langkah ini belum didukung bantuan AI.');
      return;
    }
    const buttonState = deriveAiButtonState({
      section,
      savedVersion,
      rppId: currentRppId,
      editingId: editing?.id,
      body,
      isGenerating: aiRequestGuard.isActive(),
    });
    if (buttonState.reason === 'missing_foundation') {
      goStep(2);
      showToast(mapAiErrorToTeacherCopy('AI_FOUNDATION_INCOMPLETE'));
      return;
    }

    setActiveAiStep(stepNum);
    setAiPhase('saving');
    setAiMessage(null);
    void (async () => {
      const result = await runContainedAiSectionFlow({
        section,
        body,
        guard: aiRequestGuard,
        ensureSaved: async () => {
          const rppId = await persistDraftForAi();
          setAiPhase('preparing');
          return rppId;
        },
        generate: async (request) => {
          const response = await aiGenerateRppStep(request);
          setAiPhase('checking');
          return response;
        },
      });

      if (result.status === 'duplicate') {
        setActiveAiStep(null);
        return;
      }
      if (result.status === 'missing_foundation') {
        goStep(2);
        const msg = mapAiErrorToTeacherCopy(result.code);
        setAiMessage(msg);
        showToast(msg);
        setActiveAiStep(null);
        setAiPhase('idle');
        return;
      }
      if (result.status === 'applied') {
        applyAiPatch(result.patch);
        setAiPhase('ready');
        setAiMessage('Usulan AI sudah masuk. Tinjau dan simpan kembali bila sesuai.');
        showToast(`Bagian "${steps[stepNum - 1]?.label}" siap ditinjau.`);
        setActiveAiStep(null);
        setAiPhase('idle');
        return;
      }

      const msg = mapAiErrorToTeacherCopy(result.codeOrMessage);
      setAiMessage(msg);
      showToast(msg);
      setActiveAiStep(null);
      setAiPhase('idle');
    })();
  };

  // W3-3: Simpan Draft kini nyata — memanggil createRpp/updateRpp dengan submit=false.
  // Sebelumnya berupa setTimeout(800) palsu yang tidak mempertahankan data setelah refresh.
  // State badge: dirty → saving → saved|error.
  const saveDraft = () => {
    if (writeBlocked || saveLock.current) return;
    setErr(null);
    if (!subject) return setErr('Pilih mapel terlebih dahulu.');
    if (title.trim().length < 3) return setErr('Judul minimal 3 karakter.');
    if (!academicYear) return setErr('Tahun ajaran aktif belum tersedia — hubungi admin.');

    const cleaned = cleanedBody();
    saveLock.current = true;
    setSaving(true);
    setSavedVersion('saving');
    startTransition(async () => {
      try {
        let res;
        const target = getDraftWriteTarget(lastWrite.current?.id ?? currentRppId, editing?.id);
        if (target.kind === 'update') {
          res = await editDraft(target.id, { subject, title, classId: classId || null, body: cleaned });
        } else {
          res = await createDraft({
            subject, title, classId: classId || undefined, body: cleaned, academicYear, semester, submit: false,
          });
        }
        if (!res.success) {
          if (showVersionConflict(res)) return;
          setSavedVersion('error');
          setErr(res.error ?? 'Gagal menyimpan draft.');
          showToast('Gagal menyimpan draf Modul Ajar.', 'error');
          return;
        }
        rememberWrite(res);
        if (target.kind === 'create') {
          const createdDraft = readCreatedRpp<RppItem>(res);
          if (createdDraft) {
            setCurrentRppId(createdDraft.id);
            onDraftCreated?.(createdDraft);
          }
        }
        setSavedVersion('saved');
        showToast('Draf Modul Ajar tersimpan', 'success');
      } catch (error) {
        handleSaveError(error);
      } finally {
        saveLock.current = false;
        setSaving(false);
      }
    });
  };

  const save = (submitNow: boolean) => {
    if (writeBlocked || saveLock.current) return;
    setErr(null);
    if (!subject) return setErr('Pilih mapel terlebih dahulu.');
    if (title.trim().length < 3) return setErr('Judul minimal 3 karakter.');
    if (!academicYear) return setErr('Tahun ajaran aktif belum tersedia — hubungi admin.');

    const cleanTp = tp.map((x) => x.trim()).filter(Boolean);
    const cleanAtp = atp.filter((x) => (x.tpRef ?? '').trim() || (x.indikator ?? '').trim());
    const cleanKeg = keg.filter((x) =>
      (x.pertemuan ?? '').trim() || (x.pendahuluan ?? '').trim() ||
      (x.inti ?? '').trim() || (x.penutup ?? '').trim() || (x.deskripsi ?? '').trim(),
    );
    const cleaned: ModulAjarBody = {
      ...body,
      tp: cleanTp.length ? cleanTp : undefined,
      atp: cleanAtp.length ? cleanAtp : undefined,
      kegiatan: cleanKeg.length ? cleanKeg : undefined,
      profilDimensi: body.profilDimensi?.length ? body.profilDimensi : undefined,
    };
    const hasBody = Object.values(cleaned).some((v) => (Array.isArray(v) ? v.length : v != null && String(v).trim() !== ''));
    if (!hasBody) return setErr('Isi minimal satu bagian Modul Ajar (mis. CP/TP atau Kegiatan).');

    const content = [
      cleaned.cp ? `CP: ${cleaned.cp}` : '',
      cleanTp.length ? `TP: ${cleanTp.join(' · ')}` : '',
      cleaned.asesmen || cleaned.asesmenFormatif ? `Asesmen: ${cleaned.asesmenFormatif ?? cleaned.asesmen ?? ''}` : '',
    ].filter(Boolean).join('\n\n').slice(0, 5000) || null;

    saveLock.current = true;
    startTransition(async () => {
      try {
        let res;
        const target = getDraftWriteTarget(lastWrite.current?.id ?? currentRppId, editing?.id);
        if (target.kind === 'update') {
          res = await editDraft(target.id, { subject, title, classId: classId || null, body: cleaned, content });
          if (res.success) {
            const saved = rememberWrite(res);
            if (submitNow) res = await submitRpp(target.id, saved?.updatedAt);
          }
        } else {
          res = await createDraft({ subject, title, classId: classId || undefined, body: cleaned, content, academicYear, semester, submit: submitNow });
        }
        if (!res.success) {
          if (showVersionConflict(res, submitNow ? 'submit' : 'save')) return;
          setSavedVersion('error');
          setErr(res.error ?? 'Gagal menyimpan Modul Ajar.');
          return;
        }
        rememberWrite(res);
        onClose();
      } catch (error) {
        handleSaveError(error);
      } finally {
        saveLock.current = false;
      }
    });
  };

  const submitReview = () => setConfirmOpen(true);
  const confirmSubmit = () => { setConfirmOpen(false); save(true); };
  const aiStatusText =
    aiPhase === 'saving' ? 'Menyimpan draf'
      : aiPhase === 'preparing' ? 'Menyiapkan bantuan'
        : aiPhase === 'checking' ? 'Memeriksa hasil'
          : aiPhase === 'ready' ? 'Siap ditinjau'
            : 'Simpan draf, lalu minta bantuan untuk satu bagian.';

  const aiButtonProps = (stepNum: number) => {
    const section = AI_STEP_SECTION[stepNum] as AiSection | undefined;
    const state = section
      ? deriveAiButtonState({
        section,
        savedVersion,
        rppId: currentRppId,
        editingId: editing?.id,
        body,
        isGenerating: activeAiStep !== null,
      })
      : { label: 'Bantu isi bagian ini', disabled: true };
    return {
      onAI: () => aiGenerate(stepNum),
      aiLabel: state.label,
      aiDisabled: state.disabled || pending || writeBlocked,
      aiBusy: activeAiStep === stepNum,
      aiTestId: step === stepNum ? 'modul-ajar-ai-active-cta' : undefined,
      aiSection: section,
    };
  };

  return (
    <Dialog open={open} onOpenChange={(o: boolean) => !o && !pending && activeAiStep === null && onClose()}>
      <DialogContent className="flex max-h-[92vh] max-w-5xl flex-col overflow-hidden p-0"
        onEscapeKeyDown={event => {
          if (retired === 'offer') {
            event.preventDefault();
            stay();
          }
        }}>
        {/* Header */}
        <DialogHeader className="border-b border-[#e6efea] px-6 py-4">
          <DialogTitle className="flex items-center gap-2 text-[18px]">
            {editing ? 'Edit Modul Ajar' : 'Buat Modul Ajar'}
            {/*
             * W3-3: Badge status jujur. Sebelumnya selalu 'Tersimpan' meski belum pernah
             * tersimpan ke server. Sekarang reflect state: Belum disimpan / Menyimpan /
             * Tersimpan / Gagal menyimpan.
             */}
            <span
              className={clsx(
                'inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[10.5px] font-bold',
                savedVersion === 'saving' && 'bg-amber-50 text-amber-700',
                savedVersion === 'saved' && 'bg-emerald-50 text-emerald-700',
                savedVersion === 'dirty' && 'bg-gray-100 text-gray-600',
                savedVersion === 'error' && 'bg-rose-50 text-rose-700',
              )}
            >
              {savedVersion === 'saving' && <Loader2 className="h-3 w-3 animate-spin" />}
              {savedVersion === 'saved' && <CheckCircle className="h-3 w-3" />}
              {savedVersion === 'dirty' && <AlertTriangle className="h-3 w-3" />}
              {savedVersion === 'error' && <AlertTriangle className="h-3 w-3" />}
              {versionConflict === 'submit'
                ? 'Pengajuan tertahan'
                : savedVersion === 'saving'
                ? 'Menyimpan...'
                : savedVersion === 'saved'
                  ? 'Tersimpan'
                  : savedVersion === 'dirty'
                    ? 'Belum disimpan'
                    : 'Gagal menyimpan'}
            </span>
          </DialogTitle>
          <DialogDescription>
            Kurikulum Merdeka · TA {academicYear || '—'} · Semester {semester}. Isi bertahap; simpan draft kapan saja.
          </DialogDescription>
        </DialogHeader>

        {versionConflict && (
          <div role="alert" className="shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-3 text-rose-950 sm:px-6">
            <div className="flex items-start gap-2">
              <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
              <div>
                <p className="text-sm font-semibold">Draf sudah berubah sejak dibuka</p>
                <p className="text-xs leading-relaxed">
                  {versionConflict === 'submit' && 'Pengajuan dihentikan. '}
                  Isian Anda tetap ada di sini. Buka daftar Modul Ajar di tab baru untuk memeriksa draf terbaru, lalu salin perubahan yang masih diperlukan.
                </p>
                <a href={`/dashboard/akademik?${new URLSearchParams({ view: 'module-authoring', academicYear, semester: String(semester) })}`}
                  target="_blank" rel="noopener noreferrer"
                  className="mt-1 inline-flex min-h-11 items-center rounded text-xs font-semibold underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700">
                  Lihat daftar Modul Ajar
                </a>
              </div>
            </div>
          </div>
        )}
        {retired && (
          <div className="shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-3 text-rose-950 sm:px-6">
            <div role="alert" className="flex items-start gap-2">
              <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
              <div>
                <p className="text-sm font-semibold">Versi aplikasi di tab ini sudah berakhir</p>
                <p className="text-xs leading-relaxed">Tindakan terakhir belum dijalankan. Isian tetap ada. Buka versi terbaru untuk melanjutkan.</p>
                {transferFailed && <p className="mt-1 text-xs font-semibold">Isian belum bisa dipindahkan. Salin isian sebelum memuat ulang.</p>}
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {retired === 'offer' && (
                <button ref={stayRef} type="button" onClick={stay}
                  className="min-h-11 rounded-lg border border-rose-200 bg-white px-3 text-xs font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700">
                  Tetap di sini
                </button>
              )}
              <button type="button" onClick={openLatest}
                className="min-h-11 rounded-lg bg-emerald-700 px-3 text-xs font-semibold text-white hover:bg-emerald-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-800">
                Buka versi terbaru
              </button>
            </div>
          </div>
        )}
        {recovery && !versionConflict && (
          <p role="status" className="shrink-0 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs font-medium text-amber-950 sm:px-6">
            {recoveryReadOnly
              ? 'Isian dipulihkan. Draf asal atau penugasan berubah. Salin isian sebelum menutup editor.'
              : savedVersion === 'saved'
                ? 'Isian dipulihkan dan draf sudah tersimpan.'
                : 'Isian dipulihkan dari tab ini. Periksa lalu simpan draf Anda.'}
          </p>
        )}

        {editing?.status === 'revision' && editing.reviewNote && (
          <div className="mx-6 mt-3 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-[12px] font-medium text-amber-700">
            <AlertTriangle className="mt-px h-4 w-4 shrink-0" /><span><b>Catatan revisi:</b> {editing.reviewNote}</span>
          </div>
        )}

        {/* Body: sidebar + content. Mobile = column (stepper atas, konten bawah); desktop = row */}
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          {/* Step sidebar — desktop */}
          <nav className="hidden w-56 shrink-0 overflow-y-auto border-r border-[#e6efea] bg-[#f9fbfa] py-3 lg:block">
            {steps.map((s) => {
              const Icon = s.icon;
              const active = step === s.n;
              return (
                <button key={s.n} type="button" onClick={() => goStep(s.n)}
                  className={clsx('flex w-full items-center gap-2.5 px-4 py-2.5 text-[12.5px] font-semibold transition',
                    active ? 'bg-emerald-50 text-emerald-700' : 'text-[#355a4e] hover:bg-white')}>
                  <span className={clsx('grid h-6 w-6 shrink-0 place-items-center rounded-md text-[10px] font-extrabold',
                    active ? 'bg-emerald-600 text-white' : 'bg-[#e6efea] text-[#6b8079]')}>
                    {s.n}
                  </span>
                  <Icon className={clsx('h-4 w-4', active ? 'text-emerald-600' : 'text-[#9bb0a8]')} />
                  <span className="flex-1 text-left">{s.label}</span>
                  {s.req && <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />}
                </button>
              );
            })}
          </nav>

          {/* Mobile stepper — atas konten (column), horizontal scroll anti-wrap */}
          <div className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-[#e6efea] px-4 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden lg:hidden">
            {steps.map((s) => (
              <button key={s.n} type="button" onClick={() => goStep(s.n)}
                className={clsx('flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-bold',
                  step === s.n ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-[#e6efea] bg-white text-[#6b8079]')}>
                <span>{s.n}</span>{s.label}
              </button>
            ))}
          </div>

          {/* Content area */}
          <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            {/* AI Assistant Bar */}
            <div className="mb-4 flex items-center gap-3 rounded-xl border border-emerald-200 bg-gradient-to-br from-violet-50 to-emerald-50 px-4 py-3">
              <Sparkles className="h-5 w-5 shrink-0 text-violet-600" />
              <div className="min-w-0 flex-1">
                <b className="block text-[12.5px] font-extrabold text-[#0f2e25]">Asisten AI Modul Ajar</b>
                <small aria-live="polite" className="text-[10.5px] font-semibold text-[#6b8079]">
                  {aiMessage ?? aiStatusText}
                </small>
              </div>
            </div>

            <div className="space-y-4">
              {/* STEP 1: Identitas */}
              <SectionCard step={1} activeStep={step} title="Identitas Modul Ajar" desc="Informasi dasar modul ajar — mata pelajaran, kelas, dan periode" req icon={Info}>
                <FieldGrid>
                  <Field label="Judul Modul Ajar" req>
                    <input ref={titleRef} value={title} onChange={(e) => { setTitle(e.target.value); markDirty(); }} className={FIELD} placeholder="cth: Merancang Jaringan LAN Sederhana" />
                  </Field>
                </FieldGrid>
                <FieldGrid cols={2}>
                  <Field label="Mata Pelajaran" req hint="Dari Penugasan">
                    <select value={subject} onChange={(e) => { setSubject(e.target.value); markDirty(); }} className={FIELD}><option value="">— pilih —</option>{subjects.map((s) => <option key={s} value={s}>{s}</option>)}</select>
                  </Field>
                  <Field label="Fase" req>
                    <select value={body.fase ?? ''} onChange={(e) => set('fase', e.target.value)} className={FIELD}><option value="">— pilih —</option><option value="E">Fase E (Kelas X)</option><option value="F">Fase F (Kelas XI-XII)</option></select>
                  </Field>
                </FieldGrid>
                <FieldGrid cols={2}>
                  <Field label="Kelas" hint="Dari Penugasan">
                    <select value={classId} onChange={(e) => { setClassId(e.target.value); markDirty(); }} className={FIELD}><option value="">— pilih kelas —</option>{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
                  </Field>
                  <Field label="Semester">
                    <select value={String(semester)} disabled className={`${FIELD} bg-[#f4f7f5] text-[#6b8079]`}><option>{semester === 1 ? 'Ganjil' : 'Genap'}</option></select>
                  </Field>
                </FieldGrid>
                <FieldGrid cols={3}>
                  <Field label="Alokasi JP" req><input value={body.jpAllocation != null ? String(body.jpAllocation) : ''} onChange={(e) => set('jpAllocation', num(e.target.value))} className={FIELD} inputMode="numeric" placeholder="6" /></Field>
                  <Field label="Durasi (menit)"><input value={body.durasiMenit != null ? String(body.durasiMenit) : ''} onChange={(e) => set('durasiMenit', num(e.target.value))} className={FIELD} inputMode="numeric" placeholder="45" /></Field>
                  <Field label="Tahun Ajaran"><input value={academicYear} readOnly className={`${FIELD} bg-[#f4f7f5] text-[#6b8079]`} /></Field>
                </FieldGrid>
                <FieldGrid>
                  <Field label="Pengembang Modul"><input value={body.pengembang ?? ''} onChange={(e) => set('pengembang', e.target.value)} className={FIELD} placeholder="Nama guru" /></Field>
                </FieldGrid>
                <FieldGrid cols={2}>
                  <Field label="KKTP"><input value={body.kktp != null ? String(body.kktp) : ''} onChange={(e) => set('kktp', num(e.target.value))} className={FIELD} inputMode="numeric" placeholder="75" /></Field>
                </FieldGrid>
              </SectionCard>

              {/* STEP 2: Capaian & TP */}
              <SectionCard step={2} activeStep={step} title="Capaian Pembelajaran (CP) & Tujuan Pembelajaran (TP)" desc="Definisikan CP berdasarkan fase, lalu turunkan ke TP yang terukur" req icon={Target} {...aiButtonProps(2)}>
                <Field label="Capaian Pembelajaran (CP)" req><textarea value={body.cp ?? ''} onChange={(e) => set('cp', e.target.value)} rows={3} className={`${FIELD} resize-y`} placeholder="Tulis CP sesuai dokumen Kurikulum Merdeka..." /></Field>
                <Field label="Kompetensi Awal" hint="Opsional"><textarea value={body.kompetensiAwal ?? ''} onChange={(e) => set('kompetensiAwal', e.target.value)} rows={2} className={`${FIELD} resize-y`} placeholder="Pengetahuan/keterampilan yang sudah dimiliki..." /></Field>
                <Field label="Tujuan Pembelajaran (TP)" req>
                  <p className="mb-2 text-[10.5px] text-[#6b8079]">Tambahkan minimal 2 TP yang terukur (gunakan kata kerja operasional Bloom)</p>
                  <ListAdd onAdd={addTp} label="Tambah TP" />
                  {tp.length === 0 && <Empty>Belum ada TP.</Empty>}
                  {tp.map((t, i) => (
                    <Row key={i} onDel={() => delTp(i)} num={i + 1} label={`TP ${i + 1}`}>
                      <input value={t} onChange={(e) => setTp(i, e.target.value)} className={FIELD} placeholder={`Tujuan Pembelajaran ${i + 1}`} />
                    </Row>
                  ))}
                </Field>
              </SectionCard>

              {/* STEP 3: ATP */}
              <SectionCard step={3} activeStep={step} title="Alur Tujuan Pembelajaran (ATP)" desc="Urutan logis TP yang membentuk alur pembelajaran berjenjang" icon={Route} {...aiButtonProps(3)}>
                <Field label="Uraian Alur"><textarea value={body.atpUraian ?? ''} onChange={(e) => set('atpUraian', e.target.value)} rows={2} className={`${FIELD} resize-y`} placeholder="Susun urutan TP dari yang paling dasar ke paling kompleks..." /></Field>
                <Field label="Indikator per TP">
                  <ListAdd onAdd={addAtp} label="Tambah Alur TP" />
                  {atp.map((a, i) => (
                    <Row key={i} onDel={() => delAtp(i)} num={i + 1} label={`TP ${i + 1} → Pertemuan`}>
                      <select value={a.tpRef ?? ''} onChange={(e) => setAtp(i, { tpRef: e.target.value })} className={`${FIELD} w-1/3`}>
                        <option value="">TP referensi</option>
                        {tp.map((_, j) => <option key={j} value={`TP ${j + 1}`}>TP {j + 1}</option>)}
                      </select>
                      <input value={a.indikator ?? ''} onChange={(e) => setAtp(i, { indikator: e.target.value })} className={FIELD} placeholder="Indikator ketercapaian" />
                    </Row>
                  ))}
                </Field>
              </SectionCard>

              {/* STEP 4: Profil */}
              <SectionCard step={4} activeStep={step} title={profileFramework.label} desc="Pilih dimensi yang dikembangkan dalam modul ajar ini" icon={Users} {...aiButtonProps(4)}>
                <Field label={profileFramework.label}>
                  <p className="mb-2 text-[10.5px] text-[#6b8079]">Pilih minimal 1 dimensi yang menjadi fokus</p>
                  <div className="flex flex-wrap gap-2">
                    {profileOptions.map((d) => {
                      const on = (body.profilDimensi ?? []).includes(d);
                      return (
                        <button type="button" key={d} onClick={() => toggleDimensi(d)}
                          className={clsx('inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[11.5px] font-bold transition',
                            on ? 'border-emerald-600 bg-emerald-50 text-emerald-700' : 'border-[#e6efea] bg-white text-[#355a4e] hover:bg-[#f4f7f5]')}>
                          {on && <CheckCircle className="h-3.5 w-3.5" />}{d}
                        </button>
                      );
                    })}
                  </div>
                </Field>
                <Field label={profileFramework.activityLabel}><textarea value={body.profilUraian ?? ''} onChange={(e) => set('profilUraian', e.target.value)} rows={2} className={`${FIELD} resize-y`} placeholder="Jelaskan bagaimana dimensi yang dipilih dikembangkan..." /></Field>
              </SectionCard>

              {/* STEP 5: Sarana & Target */}
              <SectionCard step={5} activeStep={step} title="Sarana Prasarana & Target Peserta Didik" desc="Daftar alat, bahan, dan profil peserta didik target modul ini" icon={Package} {...aiButtonProps(5)}>
                <Field label="Sarana & Prasarana"><textarea value={body.sarana ?? ''} onChange={(e) => set('sarana', e.target.value)} rows={3} className={`${FIELD} resize-y`} placeholder="Alat, bahan, software, ruangan yang dibutuhkan..." /></Field>
                <Field label="Target Peserta Didik"><textarea value={body.target ?? ''} onChange={(e) => set('target', e.target.value)} rows={2} className={`${FIELD} resize-y`} placeholder="Karakteristik peserta didik target modul ini..." /></Field>
                <Field label="Model Pembelajaran">
                  <select value={body.model ?? ''} onChange={(e) => set('model', e.target.value)} className={FIELD}>
                    <option value="">— pilih —</option>
                    {MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
                  </select>
                </Field>
              </SectionCard>

              {/* STEP 6: Kegiatan Pembelajaran — Timeline */}
              <SectionCard step={6} activeStep={step} title="Kegiatan Pembelajaran" desc="Rincian kegiatan: Pendahuluan, Inti, dan Penutup untuk setiap pertemuan" req icon={Layers} {...aiButtonProps(6)}>
                <ListAdd onAdd={addKeg} label="Tambah Pertemuan" />
                {keg.length === 0 && <Empty>Belum ada pertemuan.</Empty>}
                {keg.map((k, i) => (
                  <div key={i} className="rounded-xl border border-[#e6efea] bg-[#f9fbfa] p-3">
                    <div className="mb-3 flex items-center justify-between">
                      <input value={k.pertemuan ?? ''} onChange={(e) => setKeg(i, { pertemuan: e.target.value })} className={`${FIELD} max-w-xs`} placeholder={`Pertemuan ${i + 1}`} />
                      <button type="button" onClick={() => delKeg(i)} className="rounded-lg border border-rose-200 bg-rose-50 p-1.5 text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                    </div>
                    {/* Timeline */}
                    <div className="relative space-y-3 border-l-2 border-[#e6efea] pl-5">
                      {/* Pendahuluan */}
                      <TimelineDot color="sky" label="Kegiatan Pendahuluan (15 menit)">
                        <textarea value={k.pendahuluan ?? ''} onChange={(e) => setKeg(i, { pendahuluan: e.target.value })} rows={2} className={`${FIELD} resize-y`} placeholder="Apersepsi, motivasi, penyampaian tujuan..." />
                      </TimelineDot>
                      {/* Inti */}
                      <TimelineDot color="emerald" label="Kegiatan Inti (60 menit)">
                        <textarea value={k.inti ?? ''} onChange={(e) => setKeg(i, { inti: e.target.value })} rows={3} className={`${FIELD} resize-y`} placeholder="Sintaks model pembelajaran, aktivitas guru & siswa..." />
                        <Field label="Diferensiasi" hint="Opsional">
                          <textarea value={k.diferensiasi ?? ''} onChange={(e) => setKeg(i, { diferensiasi: e.target.value })} rows={2} className={`${FIELD} resize-y`} placeholder="Strategi diferensiasi konten/proses/produk..." />
                        </Field>
                      </TimelineDot>
                      {/* Penutup */}
                      <TimelineDot color="violet" label="Kegiatan Penutup (15 menit)">
                        <textarea value={k.penutup ?? ''} onChange={(e) => setKeg(i, { penutup: e.target.value })} rows={2} className={`${FIELD} resize-y`} placeholder="Kesimpulan, refleksi, tindak lanjut..." />
                      </TimelineDot>
                    </div>
                  </div>
                ))}
              </SectionCard>

              {/* STEP 7: Asesmen — Diagnostik/Formatif/Sumatif */}
              <SectionCard step={7} activeStep={step} title="Asesmen" desc="Rencana penilaian: diagnostik, formatif, dan sumatif" req icon={ClipboardCheck} {...aiButtonProps(7)}>
                {/* Diagnostik */}
                <AssessCard type="diag" title="Asesmen Diagnostik" desc="Awal pembelajaran — petakan pengetahuan awal">
                  <textarea value={body.asesmenDiagnostik ?? ''} onChange={(e) => set('asesmenDiagnostik', e.target.value)} rows={2} className={`${FIELD} resize-y`} placeholder="Jenis & deskripsi asesmen diagnostik (mis. 3-5 PG atau essay)..." />
                </AssessCard>
                {/* Formatif */}
                <AssessCard type="form" title="Asesmen Formatif" desc="Selama pembelajaran — pantau perkembangan">
                  <textarea value={body.asesmenFormatif ?? ''} onChange={(e) => set('asesmenFormatif', e.target.value)} rows={2} className={`${FIELD} resize-y`} placeholder="Jenis & deskripsi asesmen formatif (mis. 5-10 PG, essay, praktikum)..." />
                </AssessCard>
                {/* Sumatif */}
                <AssessCard type="sum" title="Asesmen Sumatif" desc="Akhir modul — ukur ketercapaian TP">
                  <div className="mb-2 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-[11px] font-semibold text-amber-700">
                    <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
                    <span><b>Saran:</b> Soal sumatif banyak (35-45 PG + proyek) — sebaiknya dibuat di form tersendiri. Isi di bawah adalah kerangka awal.</span>
                  </div>
                  <textarea value={body.asesmenSumatif ?? ''} onChange={(e) => set('asesmenSumatif', e.target.value)} rows={2} className={`${FIELD} resize-y`} placeholder="Jenis & deskripsi asesmen sumatif (mis. 35-45 PG + proyek akhir)..." />
                </AssessCard>
                {/* Legacy field */}
                <Field label="Catatan Asesmen Tambahan" hint="Opsional"><textarea value={body.asesmen ?? ''} onChange={(e) => set('asesmen', e.target.value)} rows={2} className={`${FIELD} resize-y`} placeholder="Rencana asesmen tambahan..." /></Field>
              </SectionCard>

              {/* STEP 8: Pengayaan & Remedial */}
              <SectionCard step={8} activeStep={step} title="Pengayaan & Remedial" desc="Strategi untuk peserta didik yang sudah tuntas dan yang belum tuntas" icon={TrendingUp} {...aiButtonProps(8)}>
                <FieldGrid cols={2}>
                  <Field label="Pengayaan" hint="Untuk siswa tuntas"><textarea value={body.pengayaan ?? ''} onChange={(e) => set('pengayaan', e.target.value)} rows={3} className={`${FIELD} resize-y`} placeholder="Aktivitas tambahan untuk memperdalam..." /></Field>
                  <Field label="Remedial" hint="Untuk siswa belum tuntas"><textarea value={body.remedial ?? ''} onChange={(e) => set('remedial', e.target.value)} rows={3} className={`${FIELD} resize-y`} placeholder="Strategi bantuan untuk mencapai ketuntasan..." /></Field>
                </FieldGrid>
              </SectionCard>

              {/* STEP 9: Refleksi */}
              <SectionCard step={9} activeStep={step} title="Refleksi Guru & Peserta Didik" desc="Pertanyaan reflektif untuk evaluasi pembelajaran" icon={Lightbulb} {...aiButtonProps(9)}>
                <Field label="Refleksi Guru"><textarea value={body.refleksiGuru ?? body.refleksi ?? ''} onChange={(e) => set('refleksiGuru', e.target.value)} rows={3} className={`${FIELD} resize-y`} placeholder="Pertanyaan refleksi untuk guru setelah pembelajaran..." /></Field>
                <Field label="Refleksi Peserta Didik"><textarea value={body.refleksiSiswa ?? ''} onChange={(e) => set('refleksiSiswa', e.target.value)} rows={3} className={`${FIELD} resize-y`} placeholder="Pertanyaan refleksi untuk siswa..." /></Field>
              </SectionCard>

              {/* STEP 10: Lampiran */}
              <SectionCard step={10} activeStep={step} title="Lampiran" desc="Materi pendukung: handout, slide, video, lembar kerja" icon={Paperclip} {...aiButtonProps(10)}>
                <Field label="Catatan Lampiran" hint="Opsional"><textarea value={body.lampiran ?? ''} onChange={(e) => set('lampiran', e.target.value)} rows={6} className={`${FIELD} resize-y`} placeholder="Daftar lampiran pendukung, lembar kerja, handout, atau tautan belajar yang sudah diverifikasi." /></Field>
                <Field label="URL Eksternal" hint="Opsional"><input value={body.lampiranUrl ?? ''} onChange={(e) => set('lampiranUrl', e.target.value)} className={FIELD} type="url" placeholder="https://link-video-pembelajaran.com" /></Field>
              </SectionCard>

              {/* STEP 11: Rekap */}
              <SectionCard step={11} activeStep={step} title="Rekap Modul Ajar" desc="Rangkuman seluruh isian modul ajar untuk ditinjau sebelum diajukan" icon={FileCheck}>
                <div className="rounded-xl border border-[#e6efea] bg-white p-5 shadow-sm">
                  <div className="mb-4 border-b-2 border-emerald-600 pb-3 text-center">
                    <h2 className="text-[16px] font-extrabold tracking-tight text-[#0f2e25]">MODUL AJAR</h2>
                    <p className="text-[11px] font-semibold text-[#6b8079]">Kurikulum Merdeka — SMK Darussalam Subah</p>
                  </div>
                  <div className="mb-4 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] lg:grid-cols-4">
                    <RekapRow label="Mata Pelajaran" value={subject} />
                    <RekapRow label="Kelas" value={classes.find((c) => c.id === classId)?.name ?? 'Umum'} />
                    <RekapRow label="Fase" value={body.fase ?? '—'} />
                    <RekapRow label="Semester" value={semester === 1 ? 'Ganjil' : 'Genap'} />
                    <RekapRow label="Alokasi JP" value={body.jpAllocation != null ? `${body.jpAllocation} JP` : '—'} />
                    <RekapRow label="Tahun Ajaran" value={academicYear || '—'} />
                    <RekapRow label="Pengembang" value={body.pengembang ?? '—'} />
                    <RekapRow label="Judul" value={title || '—'} />
                  </div>
                  <RekapBlock label="Capaian Pembelajaran (CP)">{body.cp || <em className="text-[#9bb0a8]">Belum diisi</em>}</RekapBlock>
                  <RekapBlock label="Tujuan Pembelajaran (TP)">
                    {tp.filter((t) => t.trim()).length > 0 ? <ul className="list-disc pl-4">{tp.filter((t) => t.trim()).map((t, i) => <li key={i}>{t}</li>)}</ul> : <em className="text-[#9bb0a8]">Belum diisi</em>}
                  </RekapBlock>
                  <RekapBlock label={profileFramework.label}>{body.profilDimensi?.length ? body.profilDimensi.join(', ') : <em className="text-[#9bb0a8]">Belum dipilih</em>}</RekapBlock>
                  <RekapBlock label="Kegiatan Pembelajaran">
                    {keg.length > 0 ? keg.map((k, i) => <div key={i} className="mb-1"><b>{k.pertemuan ?? `Pertemuan ${i + 1}`}:</b> {k.pendahuluan ? 'Pendahuluan ✓' : ''} {k.inti ? 'Inti ✓' : ''} {k.penutup ? 'Penutup ✓' : ''}</div>) : <em className="text-[#9bb0a8]">Belum diisi</em>}
                  </RekapBlock>
                  <RekapBlock label="Asesmen">{body.asesmenDiagnostik || body.asesmenFormatif || body.asesmenSumatif ? `${body.asesmenDiagnostik ? 'Diagnostik ✓ ' : ''}${body.asesmenFormatif ? 'Formatif ✓ ' : ''}${body.asesmenSumatif ? 'Sumatif ✓' : ''}` : <em className="text-[#9bb0a8]">Belum diisi</em>}</RekapBlock>
                </div>
              </SectionCard>
            </div>

            {err && (
              <div className="mt-4 flex items-center gap-2 rounded-lg bg-rose-50 px-3 py-2 text-[12px] font-semibold text-rose-600"><AlertTriangle className="h-4 w-4 shrink-0" />{err}</div>
            )}
          </div>
        </div>

        {/* Footer action bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#e6efea] bg-white px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => step > 1 && goStep(step - 1)} disabled={step === 1}
              className="inline-flex items-center gap-1 rounded-xl border border-[#e6efea] bg-white px-3 py-2 text-[12.5px] font-bold text-[#355a4e] hover:bg-[#f4f7f5] disabled:opacity-40">
              <ChevronLeft className="h-4 w-4" />Prev
            </button>
            <span className="text-[11.5px] font-bold text-[#6b8079]">{step} / 11</span>
            <button type="button" onClick={() => step < 11 && goStep(step + 1)} disabled={step === 11}
              className="inline-flex items-center gap-1 rounded-xl border border-[#e6efea] bg-white px-3 py-2 text-[12.5px] font-bold text-[#355a4e] hover:bg-[#f4f7f5] disabled:opacity-40">
              Next<ChevronRight className="h-4 w-4" />
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} disabled={pending || activeAiStep !== null} className="rounded-xl border border-[#e6efea] bg-white px-4 py-2 text-[13px] font-bold text-[#355a4e] hover:bg-[#f4f7f5] disabled:opacity-50">Batal</button>
            <button type="button" onClick={saveDraft} disabled={pending || activeAiStep !== null || writeBlocked}
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-[13px] font-bold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}Simpan Draft
            </button>
            <button type="button" onClick={submitReview} disabled={pending || activeAiStep !== null || writeBlocked}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-[13px] font-bold text-white hover:bg-emerald-700 disabled:opacity-50">
              {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}Ajukan
            </button>
          </div>
        </div>

        {/* Confirm dialog */}
        {confirmOpen && (
          <div className="absolute inset-0 z-50 flex items-center justify-center bg-[#0f2e25]/50 backdrop-blur-sm">
            <div className="w-full max-w-sm rounded-2xl bg-white p-6 text-center shadow-2xl">
              <div className="mx-auto mb-3 grid h-14 w-14 place-items-center rounded-full bg-emerald-50 text-emerald-600"><Send className="h-7 w-7" /></div>
              <h3 className="mb-1.5 text-[16px] font-extrabold text-[#0f2e25]">Ajukan Modul Ajar?</h3>
              <p className="mb-4 text-[13px] font-semibold text-[#6b8079]">Modul ajar akan dikirim ke reviewer akademik. Anda tidak dapat mengubah modul setelah diajukan sampai direview.</p>
              <div className="flex gap-2">
                <button type="button" onClick={() => setConfirmOpen(false)} className="flex-1 rounded-xl bg-[#f4f7f5] px-4 py-2.5 text-[13px] font-bold text-[#355a4e] hover:bg-[#e6efea]">Batal</button>
                <button type="button" onClick={confirmSubmit} className="flex-1 rounded-xl bg-emerald-600 px-4 py-2.5 text-[13px] font-bold text-white hover:bg-emerald-700">Ya, Ajukan</button>
              </div>
            </div>
          </div>
        )}

        {/* Toast */}
        {toast && !retired && !versionConflict && (
          <div role={toast.tone === 'error' ? 'alert' : 'status'} className={clsx(
            'pointer-events-none absolute bottom-20 left-1/2 z-50 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-xl px-4 py-3 text-[13px] font-semibold text-white shadow-xl',
            toast.tone === 'error' ? 'bg-rose-900' : 'bg-[#0f2e25]',
          )}>
            <span className="inline-flex items-center gap-2">
              {toast.tone === 'error' && <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />}
              {toast.tone === 'success' && <CheckCircle aria-hidden="true" className="h-4 w-4 shrink-0 text-emerald-300" />}
              {toast.tone === 'info' && <Info aria-hidden="true" className="h-4 w-4 shrink-0" />}
              {toast.message}
            </span>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── Helper Components ──────────────────────────────────────────────

function SectionCard({ step, activeStep, title, desc, req, icon: Icon, onAI, aiLabel, aiDisabled, aiBusy, aiTestId, aiSection, simLabel, children }: {
  step: number; activeStep: number; title: string; desc: string; req?: boolean;
  icon: React.ComponentType<{ className?: string }>;
  onAI?: () => void;
  aiLabel?: string;
  aiDisabled?: boolean;
  aiBusy?: boolean;
  aiTestId?: string;
  aiSection?: AiSection;
  simLabel?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={clsx('rounded-2xl border border-[#e6efea] bg-white p-5 shadow-sm', activeStep !== step && 'hidden lg:block')}>
      <div className="mb-4 flex items-start gap-3">
        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-emerald-50 text-emerald-700"><Icon className="h-[18px] w-[18px]" /></div>
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-extrabold tracking-tight text-[#0f2e25]">{title}</h3>
          <p className="text-[11.5px] font-semibold text-[#6b8079]">{desc}</p>
        </div>
        {onAI && (
          <div className="flex shrink-0 items-center gap-1.5">
            {simLabel && (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-bold text-amber-500">{simLabel}</span>
            )}
            <button
              type="button"
              onClick={onAI}
              disabled={aiDisabled}
              data-testid={aiTestId}
              data-ai-section={aiSection}
              className="inline-flex items-center gap-1 rounded-lg border border-violet-300 bg-violet-50 px-2.5 py-1.5 text-[11px] font-bold text-violet-700 hover:bg-violet-100 disabled:opacity-60"
            >
              {aiBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {aiLabel ?? 'Bantu isi bagian ini'}
            </button>
          </div>
        )}
        {req && <span className="shrink-0 rounded-md bg-rose-50 px-2 py-0.5 text-[9.5px] font-extrabold text-rose-600">Wajib</span>}
      </div>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

function Field({ label, children, req, hint }: { label: string; children: React.ReactNode; req?: boolean; hint?: string }) {
  return (
    <label className="block">
      <span className={LBL}>
        {label}
        {req && <span className="ml-0.5 text-rose-500">*</span>}
        {hint && <span className="ml-auto inline-flex items-center gap-0.5 text-[10px] font-semibold text-[#0284c7]"><RefreshCw className="h-2.5 w-2.5" />{hint}</span>}
      </span>
      {children}
    </label>
  );
}

function FieldGrid({ cols = 1, children }: { cols?: 1 | 2 | 3; children: React.ReactNode }) {
  return <div className={clsx('grid gap-3', cols === 2 && 'grid-cols-2', cols === 3 && 'grid-cols-3', cols === 1 && 'grid-cols-1')}>{children}</div>;
}

function Row({ children, onDel, num, label }: { children: React.ReactNode; onDel: () => void; num: number; label: string }) {
  return (
    <div className="mt-1.5 rounded-xl border border-[#e6efea] bg-[#f9fbfa] p-3">
      <div className="mb-2 flex items-center gap-2">
        <span className="grid h-6 w-6 place-items-center rounded-md bg-emerald-600 text-[11px] font-extrabold text-white">{num}</span>
        <b className="flex-1 text-[12.5px] font-bold text-[#0f2e25]">{label}</b>
        <button type="button" onClick={onDel} className="rounded-lg border border-rose-200 bg-white p-1.5 text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
      </div>
      <div className="flex gap-2">{children}</div>
    </div>
  );
}

function ListAdd({ onAdd, label }: { onAdd: () => void; label: string }) {
  return <button type="button" onClick={onAdd} className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-emerald-300 bg-emerald-50 px-3 py-2.5 text-[12px] font-bold text-emerald-700 hover:bg-emerald-100"><Plus className="h-4 w-4" />{label}</button>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="mt-1.5 text-[12px] text-[#9bb0a8]">{children}</p>;
}

function TimelineDot({ color, label, children }: { color: 'sky' | 'emerald' | 'violet'; label: string; children: React.ReactNode }) {
  const colors = {
    sky: { dot: 'bg-sky-100 text-sky-600', text: 'text-sky-600' },
    emerald: { dot: 'bg-emerald-100 text-emerald-700', text: 'text-emerald-700' },
    violet: { dot: 'bg-violet-100 text-violet-600', text: 'text-violet-600' },
  }[color];
  return (
    <div className="relative">
      <div className={clsx('absolute -left-[26px] top-0 grid h-6 w-6 place-items-center rounded-full text-[10px] font-extrabold ring-2 ring-white', colors.dot)}>
        {color === 'sky' ? 'P' : color === 'emerald' ? 'I' : 'T'}
      </div>
      <div className="rounded-xl border border-[#e6efea] bg-white p-3">
        <div className={clsx('mb-2 text-[10.5px] font-extrabold uppercase tracking-wide', colors.text)}>{label}</div>
        <div className="space-y-2">{children}</div>
      </div>
    </div>
  );
}

function AssessCard({ type, title, desc, children }: { type: 'diag' | 'form' | 'sum'; title: string; desc: string; children: React.ReactNode }) {
  const styles = {
    diag: { bg: 'bg-sky-50', text: 'text-sky-600' },
    form: { bg: 'bg-emerald-50', text: 'text-emerald-700' },
    sum: { bg: 'bg-violet-50', text: 'text-violet-600' },
  }[type];
  return (
    <div className="rounded-xl border border-[#e6efea] bg-white p-3.5">
      <div className="mb-2.5 flex items-center gap-2">
        <div className={clsx('grid h-8 w-8 place-items-center rounded-lg', styles.bg, styles.text)}>
          {type === 'diag' ? <Info className="h-4 w-4" /> : type === 'form' ? <ClipboardCheck className="h-4 w-4" /> : <Target className="h-4 w-4" />}
        </div>
        <div><b className="text-[13px] font-extrabold text-[#0f2e25]">{title}</b><small className="block text-[10.5px] font-semibold text-[#6b8079]">{desc}</small></div>
      </div>
      {children}
    </div>
  );
}

function RekapRow({ label, value }: { label: string; value: string }) {
  return <div className="flex gap-1.5"><b className="shrink-0 font-bold text-[#355a4e]">{label}:</b><span className="font-semibold text-[#6b8079]">{value}</span></div>;
}

function RekapBlock({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-3">
      <div className="mb-1 border-b border-[#e6efea] pb-0.5 text-[11.5px] font-extrabold uppercase tracking-wide text-emerald-700">{label}</div>
      <div className="text-[11.5px] leading-relaxed text-[#355a4e]">{children}</div>
    </div>
  );
}
