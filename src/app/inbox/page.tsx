"use client";

import React, { useState, useEffect, useRef, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import AdminSidebar from "@/components/AdminSidebar";
import { 
  Send, 
  Search, 
  Plus, 
  MessageSquare, 
  Phone, 
  Check, 
  CheckCheck, 
  AlertCircle, 
  Clock, 
  RefreshCw, 
  User, 
  ShieldAlert,
  Coins,
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  Trash2,
  FileSpreadsheet,
  UploadCloud,
  Bookmark,
  Calendar,
  Play,
  Globe,
  Edit2,
  X,
  Megaphone
} from "lucide-react";
import { getAvailableLines, PhoneLine } from "@/lib/phoneLines";
import SmsTemplatesManager from "@/components/admin/SmsTemplatesManager";
import {
  SmsTemplate,
  DEFAULT_TEMPLATES,
  TEMPLATES_STORAGE_KEY,
} from "@/lib/smsTemplates";
import BulkSmsManager, {
  SCHEDULE_TIMEZONES,
  formatScheduleSummary,
  isScheduledInPast,
  getMinDateTimeLocal,
  getDefaultFutureSchedule,
} from "@/components/admin/BulkSmsManager";

interface Contact {
  id: string;
  phone_e164: string;
  display_name: string | null;
  do_not_text: boolean;
}

interface Conversation {
  id: string;
  telnyx_number: string;
  last_message_at: string;
  unread_count: number;
  interest_level?: string | null;
  campaign_name?: string | null;
  summary?: string | null;
  contacts: Contact;
}

export interface ScheduledIndividualSms {
  id: string;
  conversationId: string;
  toNumber: string;
  fromNumber: string;
  body: string;
  scheduledFor: string;
  scheduledTimezone: string;
  scheduledDisplay: string;
  createdAt: string;
}

interface Message {
  id: string;
  conversation_id: string;
  direction: "inbound" | "outbound";
  from_number: string;
  to_number: string;
  body: string;
  status: "pending" | "accepted" | "sent" | "delivered" | "failed" | "scheduled";
  error_code: string | null;
  created_at: string;
  scheduled_for?: string;
  scheduled_timezone?: string;
  scheduled_display?: string;
  campaign_name?: string | null;
  sender_name?: string | null;
}

// Dynamic SMS Segment & Cost Calculation
// Telnyx Standard SMS Rates (Verified via Telnyx Live CDR / Billing):
// - US / Canada (+1): $0.0085 per segment (~ ₹0.71 INR) [$0.0040 base + $0.0045 10DLC carrier pass-through]
// - India (+91): $0.0680 per segment (~ ₹5.68 INR) [Alphanumeric Sender ID termination]
// - International Other: ~$0.0850 per segment
function calculateSmsCost(text: string, recipientPhone?: string | null) {
  const clean = (text || "")
    .replace(/\n?<!--sent_by:(.*?)-->/g, "")
    .replace(/\n?<!--bulk_campaign:(.*?)-->/g, "")
    .trim();
  const phone = (recipientPhone || "").trim();
  const isIndia = phone.startsWith("+91") || phone.startsWith("91") || (/^[6-9]\d{9}$/.test(phone));
  const isUS = phone.startsWith("+1") || (!phone.startsWith("+") && phone.length === 10 && /^[2-9]/.test(phone));

  const ratePerSegment = isIndia ? 0.068 : isUS ? 0.0085 : 0.085;

  const charCount = clean.length;
  const isUnicode = /[^\u0000-\u007F]/.test(text);
  const segmentLimit = isUnicode ? 70 : 160;

  const segmentCount = charCount === 0 ? 0 : Math.ceil(charCount / segmentLimit);
  const billedSegments = Math.max(1, segmentCount);
  const totalCostUsd = (billedSegments * ratePerSegment).toFixed(4);
  const inrEstimate = isIndia
    ? (billedSegments * 5.68).toFixed(2)
    : isUS
    ? (billedSegments * 0.71).toFixed(2)
    : null;

  return {
    isIndia,
    isUS,
    ratePerSegment,
    isUnicode,
    segmentLimit,
    segmentCount,
    billedSegments,
    totalCostUsd,
    inrEstimate,
    displayCost: isIndia
      ? `~$${totalCostUsd} (₹${inrEstimate})`
      : isUS
      ? `~$${totalCostUsd} (₹${inrEstimate})`
      : `~$${totalCostUsd}`,
  };
}

function SmsInboxContent() {
  const searchParams = useSearchParams();
  const phoneParam = searchParams.get("phone");
  const tabParam = searchParams.get("tab");

  // Top Section Switcher: "individual" | "templates" | "bulk"
  const [activeSection, setActiveSection] = useState<"individual" | "templates" | "bulk">(() => {
    if (tabParam === "bulk") return "bulk";
    if (tabParam === "templates" || tabParam === "format") return "templates";
    return "individual";
  });
  const [appliedDraftTemplate, setAppliedDraftTemplate] = useState<string | null>(null);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputText, setInputText] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [loadingConv, setLoadingConv] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [syncingTelnyx, setSyncingTelnyx] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Sender Number Line Selection
  const [availableLines, setAvailableLines] = useState<PhoneLine[]>(() => getAvailableLines("+13464770028"));
  const [selectedFromNumber, setSelectedFromNumber] = useState<string>("+13464770028");
  const [isCustomSender, setIsCustomSender] = useState(false);
  const [customSenderInput, setCustomSenderInput] = useState("");

  // New Conversation Modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newPhone, setNewPhone] = useState("");
  const [newName, setNewName] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [detectedCountry, setDetectedCountry] = useState<string | null>(null);
  const [newStage, setNewStage] = useState("prospect");
  const [creatingConv, setCreatingConv] = useState(false);

  // Delete Confirmation Modal
  const [confirmDeleteModal, setConfirmDeleteModal] = useState<{
    isOpen: boolean;
    type: "conversation" | "message";
    id: string;
    label?: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Individual Schedule SMS State
  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [scheduleModalText, setScheduleModalText] = useState("");
  const [scheduleModalDateTime, setScheduleModalDateTime] = useState<string>(() =>
    getDefaultFutureSchedule("America/Chicago")
  );
  const [scheduleModalTimezone, setScheduleModalTimezone] = useState<string>("America/Chicago");
  const [scheduledSuccessToast, setScheduledSuccessToast] = useState<string | null>(null);

  // Edit Contact Name State
  const [editingContactModal, setEditingContactModal] = useState<{
    conversationId: string;
    contactId?: string;
    currentName: string;
    phone: string;
  } | null>(null);
  const [editContactNameInput, setEditContactNameInput] = useState("");
  const [savingContactName, setSavingContactName] = useState(false);

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const prevMsgCountRef = useRef(0);
  const shouldScrollBottomRef = useRef(true);
  const messageTextareaRef = useRef<HTMLTextAreaElement>(null);

  // SMS Templates for Quick Insertion in Individual Chat
  const [smsTemplates, setSmsTemplates] = useState<SmsTemplate[]>(() => {
    if (typeof window !== "undefined") {
      try {
        const stored = localStorage.getItem(TEMPLATES_STORAGE_KEY);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
      } catch {}
    }
    return DEFAULT_TEMPLATES;
  });
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("");

  // Current Logged-in Portal User State
  const [currentUser, setCurrentUser] = useState<{
    display_name: string;
    role: string;
    portal_type: string;
  }>({
    display_name: "Spyke super admin",
    role: "Super Admin",
    portal_type: "superadmin",
  });

  useEffect(() => {
    // 1. Read cookies for instantaneous zero-lag display
    const cookies = document.cookie.split(";").reduce((acc: any, cookie) => {
      const [key, val] = cookie.trim().split("=");
      if (key && val) {
        try {
          acc[key] = decodeURIComponent(val);
        } catch {
          acc[key] = val;
        }
      }
      return acc;
    }, {});

    const portalType = cookies.portal_role || "superadmin";
    const displayName = cookies.portal_user_name || (portalType === "superadmin" ? "Spyke super admin" : "Team Member");
    const roleName = cookies.portal_user_role || (portalType === "superadmin" ? "Super Admin" : "Agent");

    setCurrentUser({
      display_name: displayName,
      role: roleName,
      portal_type: portalType,
    });

    // 2. Fetch authenticated user details from /api/admin/me
    fetch("/api/admin/me")
      .then((res) => res.json())
      .then((data) => {
        if (data.ok && data.user) {
          setCurrentUser({
            display_name: data.user.display_name || "Team Member",
            role: data.user.role || "Agent",
            portal_type: data.user.portal_type || "internal",
          });
        }
      })
      .catch(() => {});
  }, []);

  const isSuperadmin =
    currentUser.portal_type === "superadmin" ||
    currentUser.role?.toLowerCase()?.includes("super admin") ||
    currentUser.display_name?.toLowerCase()?.includes("super admin");

  // Bulk Campaigns Data for Attribution in Individual Chat
  interface BulkBatchInfo {
    batchName: string;
    messageTemplate?: string;
    recipients?: Array<{
      phone?: string;
      name?: string;
      company?: string;
    }>;
  }
  const [bulkBatches, setBulkBatches] = useState<BulkBatchInfo[]>([]);
  const [phoneToCampaignMap, setPhoneToCampaignMap] = useState<Record<string, string>>({});

  useEffect(() => {
    const fetchBatches = async () => {
      try {
        const res = await fetch("/api/sms/bulk/batches");
        const data = await res.json();
        if (data.ok && Array.isArray(data.batches)) {
          setBulkBatches(data.batches);
          const map: Record<string, string> = {};
          data.batches.forEach((b: BulkBatchInfo) => {
            if (b.batchName && Array.isArray(b.recipients)) {
              b.recipients.forEach((r) => {
                const raw = (r.phone || "").trim();
                const digits = raw.replace(/\D/g, "");
                if (raw) map[raw] = b.batchName;
                if (digits) {
                  map[digits] = b.batchName;
                  map[`+${digits}`] = b.batchName;
                  if (digits.length === 10) {
                    map[`1${digits}`] = b.batchName;
                    map[`+1${digits}`] = b.batchName;
                    map[`91${digits}`] = b.batchName;
                    map[`+91${digits}`] = b.batchName;
                  }
                }
              });
            }
          });
          setPhoneToCampaignMap(map);
        }
      } catch {}
    };
    fetchBatches();
  }, []);

  // Helper to resolve if an outbound message came from a bulk campaign
  const resolveMessageCampaign = (
    msg: Message,
    recipientPhone?: string | null
  ): string | null => {
    if (msg.direction !== "outbound") return null;

    // 1. Direct tag in body: <!--bulk_campaign:XYZ-->
    const matchCampaign = msg.body?.match(/<!--bulk_campaign:(.*?)-->/);
    if (matchCampaign && matchCampaign[1]?.trim()) {
      return matchCampaign[1].trim();
    }

    const cleanMsg = (msg.body || "")
      .replace(/\n?<!--sent_by:(.*?)-->/g, "")
      .replace(/\n?<!--bulk_campaign:(.*?)-->/g, "")
      .trim();

    if (!cleanMsg) return null;

    // 2. Specific historical bulk campaigns detection
    if (
      cleanMsg.includes("Orlando HVAC companies") ||
      cleanMsg.includes("AC repair calls do you miss after hours")
    ) {
      return "Batch-Orlando-AC-Followup";
    }

    if (
      cleanMsg.includes("test messg fromSpykeAi") ||
      cleanMsg.includes("test abc test") ||
      cleanMsg.includes("test def test") ||
      cleanMsg.includes("test xyz test")
    ) {
      return "Batch-spyke-test-contacts";
    }

    // 3. Match against loaded bulk batches (by recipient list and by template)
    const targetPhone = (recipientPhone || msg.to_number || "").replace(/\D/g, "");

    for (const b of bulkBatches) {
      // 3a. Match by recipient phone + personalized template
      if (b.recipients && b.recipients.length && targetPhone) {
        const rec = b.recipients.find(
          (r) => (r.phone || "").replace(/\D/g, "") === targetPhone
        );
        if (rec) {
          const tmpl = b.messageTemplate || "";
          const expected = tmpl
            .replace(/\{name\}/gi, rec.name || "")
            .replace(/\{company\}/gi, rec.company || "")
            .replace(/\{phone\}/gi, rec.phone || "")
            .trim();

          if (expected && (cleanMsg === expected || cleanMsg.includes(expected.slice(0, 25)))) {
            return b.batchName;
          }
        }
      }

      // 3b. Match by core template text (ignoring {placeholders})
      const staticTmpl = (b.messageTemplate || "").replace(/\{.*?\}/g, "").trim();
      if (staticTmpl && staticTmpl.length >= 25 && cleanMsg.includes(staticTmpl.slice(0, 35))) {
        return b.batchName;
      }
    }

    return null;
  };

  // Merge scheduled individual messages stored locally into chat thread
  const mergeWithScheduled = (apiMsgs: Message[], convId: string): Message[] => {
    try {
      const stored = localStorage.getItem("spyke_scheduled_individual_sms_v1");
      if (!stored) return apiMsgs;
      const list: ScheduledIndividualSms[] = JSON.parse(stored);
      const convScheduled = list.filter((item) => item.conversationId === convId);
      if (convScheduled.length === 0) return apiMsgs;

      const scheduledAsMsgs: Message[] = convScheduled.map((item) => ({
        id: item.id,
        conversation_id: item.conversationId,
        direction: "outbound",
        from_number: item.fromNumber,
        to_number: item.toNumber,
        body: item.body,
        status: "scheduled",
        error_code: null,
        created_at: item.createdAt,
        scheduled_for: item.scheduledFor,
        scheduled_timezone: item.scheduledTimezone,
        scheduled_display: item.scheduledDisplay,
      }));

      return [...apiMsgs, ...scheduledAsMsgs];
    } catch (e) {
      return apiMsgs;
    }
  };

  // 1. Fetch conversations (with support for auto-opening/creating phone numbers from dialer)
  const fetchConversations = async (silent = false, targetPhone?: string) => {
    if (!silent) setLoadingConv(true);
    try {
      const res = await fetch("/api/sms/conversations");
      const data = await res.json();
      if (data.ok) {
        const convList: Conversation[] = data.conversations || [];
        setConversations(convList);

        // Check if there is a target phone number requested from dialer or query param
        const phoneToOpen =
          targetPhone ||
          phoneParam ||
          (typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("phone") : null);

        if (phoneToOpen) {
          const cleanTarget = phoneToOpen.trim().replace(/[\s\-\(\)]/g, "");
          const match = convList.find((c) => {
            const p = (c.contacts?.phone_e164 || "").replace(/[\s\-\(\)]/g, "");
            return p === cleanTarget || p.endsWith(cleanTarget) || cleanTarget.endsWith(p);
          });

          if (match) {
            setActiveConvId(match.id);
            return;
          } else if (!silent) {
            // Auto-create new conversation with this phone number so user is immediately ready to chat!
            try {
              const createRes = await fetch("/api/sms/conversations", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  phone: cleanTarget,
                  displayName: cleanTarget,
                  interest_level: "prospect",
                }),
              });
              const createData = await createRes.json();
              if (createData.ok && createData.conversationId) {
                const refetchRes = await fetch("/api/sms/conversations");
                const refetchData = await refetchRes.json();
                if (refetchData.ok) {
                  setConversations(refetchData.conversations || []);
                  setActiveConvId(createData.conversationId);
                  return;
                }
              }
            } catch (createErr) {
              console.error("Auto-create conversation failed", createErr);
            }
          }
        }

        if (!activeConvId && convList.length > 0 && !silent) {
          if (typeof window !== "undefined" && window.innerWidth >= 768) {
            setActiveConvId(convList[0].id);
          }
        }
      }
    } catch (err) {
      console.error("Failed to fetch conversations", err);
    } finally {
      if (!silent) setLoadingConv(false);
    }
  };

  // 2. Fetch messages for selected conversation
  const fetchMessages = async (convId: string, silent = false) => {
    if (!silent) setLoadingMessages(true);
    try {
      const res = await fetch(`/api/sms/messages?conversationId=${convId}`);
      const data = await res.json();
      if (data.ok) {
        const newMsgs: Message[] = mergeWithScheduled(data.messages || [], convId);
        setMessages((prev) => {
          // Check if data actually changed to avoid useless re-renders
          if (
            prev.length === newMsgs.length &&
            prev.every((p, idx) => {
              const n = newMsgs[idx];
              return (
                p?.id === n?.id &&
                p?.status === n?.status &&
                p?.body === n?.body &&
                p?.sender_name === n?.sender_name &&
                p?.campaign_name === n?.campaign_name
              );
            })
          ) {
            return prev;
          }
          if (newMsgs.length > prev.length) {
            shouldScrollBottomRef.current = true;
          }
          return newMsgs;
        });
      }
    } catch (err) {
      console.error("Failed to fetch messages", err);
    } finally {
      if (!silent) setLoadingMessages(false);
    }
  };

  // Check and auto-trigger individual scheduled SMS when their time arrives
  useEffect(() => {
    const checkScheduledMessages = async () => {
      try {
        const stored = localStorage.getItem("spyke_scheduled_individual_sms_v1");
        if (!stored) return;
        const list: ScheduledIndividualSms[] = JSON.parse(stored);
        if (!Array.isArray(list) || list.length === 0) return;

        const now = new Date();
        const dueList: ScheduledIndividualSms[] = [];
        const remainingList: ScheduledIndividualSms[] = [];

        for (const item of list) {
          const targetDate = new Date(item.scheduledFor);
          if (now.getTime() >= targetDate.getTime()) {
            dueList.push(item);
          } else {
            remainingList.push(item);
          }
        }

        if (dueList.length > 0) {
          localStorage.setItem("spyke_scheduled_individual_sms_v1", JSON.stringify(remainingList));

          for (const item of dueList) {
            try {
              await fetch("/api/sms/send", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  to: item.toNumber,
                  text: item.body,
                  conversationId: item.conversationId,
                  from: item.fromNumber,
                  senderName: currentUser.display_name,
                }),
              });
            } catch (err) {
              console.error("Failed to send scheduled message:", err);
            }
          }

          if (activeConvId) {
            fetchMessages(activeConvId, true);
          }
          fetchConversations(true);
        }
      } catch (e) {
        console.error("Scheduled messages timer error", e);
      }
    };

    checkScheduledMessages();
    const interval = setInterval(checkScheduledMessages, 15000);
    return () => clearInterval(interval);
  }, [activeConvId]);

  const handleSyncTelnyx = async (silent = false) => {
    if (!silent) setSyncingTelnyx(true);
    try {
      const res = await fetch("/api/sms/sync-telnyx", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 250 }),
      });
      const data = await res.json();
      if (data?.ok && data?.syncedCount > 0) {
        await fetchConversations(true);
        if (activeConvId) {
          await fetchMessages(activeConvId, true);
        }
      }
    } catch (err) {
      if (!silent) console.error("Telnyx sync failed:", err);
    } finally {
      if (!silent) setSyncingTelnyx(false);
    }
  };

  // Initial load and whenever phoneParam changes
  useEffect(() => {
    fetchConversations(false, phoneParam || undefined);
    handleSyncTelnyx(true);
  }, [phoneParam]);

  // Poll for messages and updates every 4 seconds without jumping scroll
  useEffect(() => {
    const interval = setInterval(() => {
      fetchConversations(true);
      if (activeConvId) {
        fetchMessages(activeConvId, true);
      }
    }, 4000);
    return () => clearInterval(interval);
  }, [activeConvId]);

  // When active conversation changes
  useEffect(() => {
    if (activeConvId) {
      shouldScrollBottomRef.current = true;
      prevMsgCountRef.current = 0;
      fetchMessages(activeConvId);
      setErrorBanner(null);
    }
  }, [activeConvId]);

  // Fixed scroll logic: Only scroll when new message is added or conversation changed
  useEffect(() => {
    if (shouldScrollBottomRef.current || messages.length > prevMsgCountRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: prevMsgCountRef.current === 0 ? "auto" : "smooth" });
      shouldScrollBottomRef.current = false;
    }
    prevMsgCountRef.current = messages.length;
  }, [messages]);

  // Active conversation object
  const activeConv = conversations.find((c) => c.id === activeConvId);

  // Sync SMS templates from localStorage & Cloud API
  useEffect(() => {
    try {
      const stored = localStorage.getItem(TEMPLATES_STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setSmsTemplates(parsed);
        }
      }
    } catch {}

    fetch("/api/sms/templates")
      .then((res) => res.json())
      .then((data) => {
        if (data.ok && Array.isArray(data.templates) && data.templates.length > 0) {
          setSmsTemplates(data.templates);
          try {
            localStorage.setItem(TEMPLATES_STORAGE_KEY, JSON.stringify(data.templates));
          } catch {}
        }
      })
      .catch(() => {});
  }, [activeSection]);

  // Handler to choose template and automatically fill into text box with auto-resize
  const handleSelectTemplate = (templateId: string) => {
    setSelectedTemplateId(templateId);
    if (!templateId) return;

    const tpl = smsTemplates.find((t) => t.id === templateId);
    if (!tpl) return;

    let textToInsert = tpl.body;

    // Contact name personalization
    const contactName = (activeConv?.contacts?.display_name || "").trim();
    if (contactName && contactName !== activeConv?.contacts?.phone_e164) {
      textToInsert = textToInsert.replace(/\{name\}/gi, contactName);
    }
    // Contact phone personalization
    const contactPhone = (activeConv?.contacts?.phone_e164 || "").trim();
    if (contactPhone) {
      textToInsert = textToInsert.replace(/\{phone\}/gi, contactPhone);
    }

    setInputText(textToInsert);

    // Auto-focus and expand textarea height smoothly
    setTimeout(() => {
      if (messageTextareaRef.current) {
        messageTextareaRef.current.style.height = "auto";
        messageTextareaRef.current.style.height = `${Math.min(messageTextareaRef.current.scrollHeight, 120)}px`;
        messageTextareaRef.current.focus();
      }
    }, 30);
  };

  // Send message handler
  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputText.trim() || !activeConv || sending) return;

    if (activeConv.contacts?.do_not_text) {
      setErrorBanner("Cannot send message: Recipient has opted out (do-not-text).");
      return;
    }

    setSending(true);
    setErrorBanner(null);

    const tempText = inputText.trim();
    setInputText("");
    setSelectedTemplateId("");
    if (messageTextareaRef.current) {
      messageTextareaRef.current.style.height = "auto";
    }

    const effectiveSender = (selectedFromNumber || activeConv.telnyx_number || "+13464770028").trim();
    const currentSenderName = currentUser?.display_name || "";

    // Optimistic UI update
    const optimisticMsg: Message = {
      id: "temp-" + Date.now(),
      conversation_id: activeConv.id,
      direction: "outbound",
      from_number: effectiveSender,
      to_number: activeConv.contacts.phone_e164,
      body: currentSenderName ? `${tempText}\n<!--sent_by:${currentSenderName}-->` : tempText,
      status: "pending",
      error_code: null,
      created_at: new Date().toISOString(),
    };

    shouldScrollBottomRef.current = true;
    setMessages((prev) => [...prev, optimisticMsg]);

    try {
      const res = await fetch("/api/sms/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: activeConv.contacts.phone_e164,
          text: tempText,
          conversationId: activeConv.id,
          from: effectiveSender,
          senderName: currentUser.display_name,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.ok) {
        setErrorBanner(data.message || "Failed to send SMS message.");
        setMessages((prev) =>
          prev.map((m) => (m.id === optimisticMsg.id ? { ...m, status: "failed" } : m))
        );
      } else {
        fetchMessages(activeConv.id, true);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || "Network error sending SMS.");
      setMessages((prev) =>
        prev.map((m) => (m.id === optimisticMsg.id ? { ...m, status: "failed" } : m))
      );
    } finally {
      setSending(false);
    }
  };

  // Open Schedule Modal for active conversation
  const handleOpenScheduleModal = () => {
    setScheduleModalText(inputText);
    setScheduleModalDateTime(getDefaultFutureSchedule(scheduleModalTimezone));
    setShowScheduleModal(true);
  };

  // Confirm schedule individual SMS
  const handleConfirmScheduleIndividualSms = () => {
    if (!scheduleModalText.trim() || !activeConv || !scheduleModalDateTime) return;

    if (isScheduledInPast(scheduleModalDateTime, scheduleModalTimezone)) {
      setErrorBanner("Past time is not allowed while scheduling. Please choose a future date & time.");
      return;
    }

    const effectiveSender = (selectedFromNumber || activeConv.telnyx_number || "+13464770028").trim();
    const scheduleSummary = formatScheduleSummary(scheduleModalDateTime, scheduleModalTimezone);

    const newScheduledItem: ScheduledIndividualSms = {
      id: "sched-" + Date.now(),
      conversationId: activeConv.id,
      toNumber: activeConv.contacts.phone_e164,
      fromNumber: effectiveSender,
      body: scheduleModalText.trim(),
      scheduledFor: scheduleModalDateTime,
      scheduledTimezone: scheduleModalTimezone,
      scheduledDisplay: scheduleSummary,
      createdAt: new Date().toISOString(),
    };

    try {
      const stored = localStorage.getItem("spyke_scheduled_individual_sms_v1");
      const list: ScheduledIndividualSms[] = stored ? JSON.parse(stored) : [];
      const updated = [...list, newScheduledItem];
      localStorage.setItem("spyke_scheduled_individual_sms_v1", JSON.stringify(updated));
    } catch (e) {
      console.error("Failed to save scheduled individual SMS", e);
    }

    setInputText("");
    setShowScheduleModal(false);
    fetchMessages(activeConv.id, true);
    setScheduledSuccessToast(`Message scheduled for ${scheduleSummary}!`);
    setTimeout(() => setScheduledSuccessToast(null), 4000);
  };

  // Send a scheduled message immediately
  const handleSendScheduledNow = async (scheduledId: string) => {
    try {
      const stored = localStorage.getItem("spyke_scheduled_individual_sms_v1");
      if (!stored) return;
      const list: ScheduledIndividualSms[] = JSON.parse(stored);
      const target = list.find((item) => item.id === scheduledId);
      if (!target) return;

      const remaining = list.filter((item) => item.id !== scheduledId);
      localStorage.setItem("spyke_scheduled_individual_sms_v1", JSON.stringify(remaining));

      await fetch("/api/sms/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: target.toNumber,
          text: target.body,
          conversationId: target.conversationId,
          from: target.fromNumber,
          senderName: currentUser.display_name,
        }),
      });

      if (activeConvId) {
        fetchMessages(activeConvId, true);
      }
      fetchConversations(true);
    } catch (err) {
      console.error("Failed to send scheduled message now", err);
    }
  };

  // Cancel / delete a scheduled individual message
  const handleCancelScheduled = (scheduledId: string) => {
    try {
      const stored = localStorage.getItem("spyke_scheduled_individual_sms_v1");
      if (!stored) return;
      const list: ScheduledIndividualSms[] = JSON.parse(stored);
      const remaining = list.filter((item) => item.id !== scheduledId);
      localStorage.setItem("spyke_scheduled_individual_sms_v1", JSON.stringify(remaining));

      if (activeConvId) {
        fetchMessages(activeConvId, true);
      }
    } catch (err) {
      console.error("Failed to cancel scheduled message", err);
    }
  };

  // Open modal to edit a contact's display name
  const handleOpenEditContact = (conv: Conversation) => {
    const curName = conv.contacts?.display_name || conv.contacts?.phone_e164 || "";
    setEditingContactModal({
      conversationId: conv.id,
      contactId: conv.contacts?.id,
      currentName: curName,
      phone: conv.contacts?.phone_e164 || "",
    });
    setEditContactNameInput(curName === conv.contacts?.phone_e164 ? "" : curName);
  };

  // Save the edited contact display name
  const handleSaveContactName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingContactModal || !editContactNameInput.trim()) return;

    setSavingContactName(true);
    const newName = editContactNameInput.trim();

    try {
      const res = await fetch("/api/sms/conversations", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: editingContactModal.conversationId,
          contactId: editingContactModal.contactId,
          displayName: newName,
        }),
      });

      const data = await res.json();
      if (res.ok && data.ok) {
        // Update conversation list locally
        setConversations((prev) =>
          prev.map((c) =>
            c.id === editingContactModal.conversationId
              ? {
                  ...c,
                  contacts: {
                    ...c.contacts,
                    display_name: newName,
                  },
                }
              : c
          )
        );
        setEditingContactModal(null);
      } else {
        alert(data.message || "Failed to update contact name.");
      }
    } catch (err: any) {
      alert(err?.message || "Error updating contact name.");
    } finally {
      setSavingContactName(false);
    }
  };

  // Validate phone number strictly
  const validatePhone = (raw: string): { isValid: boolean; error?: string; formatted?: string; country?: string } => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { isValid: false, error: "Phone number is required." };
    }

    // Strict check: only digits and leading + are permitted
    if (!/^\+?[0-9]+$/.test(trimmed)) {
      return { isValid: false, error: "Only digits allowed. No letters or symbols." };
    }

    // 1. Explicit Indian number starting with +91
    if (trimmed.startsWith("+91")) {
      const digits = trimmed.slice(3);
      if (digits.length === 0) {
        return { isValid: false, error: "Enter 10-digit Indian mobile number after +91.", country: "🇮🇳 India (+91)" };
      }
      if (digits.length < 10) {
        return { isValid: false, error: `Indian number is incomplete (${digits.length}/10 digits).`, country: "🇮🇳 India (+91)" };
      }
      if (digits.length > 10) {
        return { isValid: false, error: `Indian number must be exactly 10 digits after +91 (currently ${digits.length}).`, country: "🇮🇳 India (+91)" };
      }
      if (!/^[6-9]/.test(digits)) {
        return { isValid: false, error: "Indian mobile number must start with 6, 7, 8, or 9.", country: "🇮🇳 India (+91)" };
      }
      return { isValid: true, formatted: trimmed, country: "🇮🇳 India (+91)" };
    }

    // 2. Starts with 91 (without +) and length >= 11
    if (trimmed.startsWith("91") && trimmed.length > 10) {
      const digits = trimmed.slice(2);
      if (digits.length < 10) {
        return { isValid: false, error: `Indian number is incomplete (${digits.length}/10 digits).`, country: "🇮🇳 India (+91)" };
      }
      if (digits.length > 10) {
        return { isValid: false, error: `Indian number must be 10 digits (currently ${digits.length}).`, country: "🇮🇳 India (+91)" };
      }
      if (!/^[6-9]/.test(digits)) {
        return { isValid: false, error: "Indian mobile number must start with 6, 7, 8, or 9.", country: "🇮🇳 India (+91)" };
      }
      return { isValid: true, formatted: "+91" + digits, country: "🇮🇳 India (+91)" };
    }

    // 3. Indian number entered as 10 digits starting with 6, 7, 8, 9
    if (/^[6-9]/.test(trimmed) && !trimmed.startsWith("+")) {
      if (trimmed.length < 10) {
        return { isValid: false, error: `Indian number must be 10 digits (${trimmed.length}/10 digits entered).`, country: "🇮🇳 India" };
      }
      if (trimmed.length === 10) {
        return { isValid: true, formatted: "+91" + trimmed, country: "🇮🇳 India (+91)" };
      }
      return { isValid: false, error: `Indian number must be exactly 10 digits (currently ${trimmed.length}).`, country: "🇮🇳 India" };
    }

    // 4. US / Canada (+1 or 10 digits starting with 2-5)
    if (trimmed.startsWith("+1")) {
      const digits = trimmed.slice(2);
      if (digits.length !== 10) {
        return { isValid: false, error: `US/Canada numbers must be 10 digits after +1 (currently ${digits.length}/10).`, country: "🇺🇸 US/CA (+1)" };
      }
      return { isValid: true, formatted: trimmed, country: "🇺🇸 US/CA (+1)" };
    }

    if (trimmed.length === 10) {
      return { isValid: true, formatted: "+1" + trimmed, country: "🇺🇸 US/CA (+1)" };
    }

    // 5. General international with +
    if (trimmed.startsWith("+")) {
      const digits = trimmed.slice(1);
      if (digits.length < 7 || digits.length > 15) {
        return { isValid: false, error: `International number must be between 7 and 15 digits (currently ${digits.length}).`, country: "🌐 International" };
      }
      return { isValid: true, formatted: trimmed, country: "🌐 International" };
    }

    if (trimmed.length < 10) {
      return { isValid: false, error: `Phone number is too short (${trimmed.length} digits).` };
    }

    return { isValid: true, formatted: "+" + trimmed };
  };

  // Restrict phone input keystrokes
  const handlePhoneChange = (val: string) => {
    // 1. Strip ALL non-digit characters except leading '+'
    let cleaned = val.replace(/[^0-9+]/g, "");
    if (cleaned.includes("+")) {
      cleaned = "+" + cleaned.replace(/\+/g, "");
    }

    // 2. Strict character limits:
    if (cleaned.startsWith("+91")) {
      const digits = cleaned.slice(3).replace(/\D/g, "");
      cleaned = "+91" + digits.slice(0, 10);
    } else if (cleaned.startsWith("91") && cleaned.length > 10) {
      const digits = cleaned.slice(2).replace(/\D/g, "");
      cleaned = "91" + digits.slice(0, 10);
    } else if (/^[6-9]/.test(cleaned) && !cleaned.startsWith("+")) {
      // Indian 10-digit number starting with 6-9: max 10 digits
      cleaned = cleaned.replace(/\D/g, "").slice(0, 10);
    } else if (cleaned.startsWith("+1")) {
      const digits = cleaned.slice(2).replace(/\D/g, "");
      cleaned = "+1" + digits.slice(0, 10);
    }

    setNewPhone(cleaned);

    if (cleaned.length > 0) {
      const check = validatePhone(cleaned);
      setPhoneError(check.isValid ? null : (check.error || null));
      setDetectedCountry(check.country || null);
    } else {
      setPhoneError(null);
      setDetectedCountry(null);
    }
  };

  const handlePhoneKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Allow navigational and control keys
    if (
      ["Backspace", "Delete", "Tab", "Escape", "Enter", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) ||
      ((e.ctrlKey || e.metaKey) && ["a", "c", "v", "x"].includes(e.key.toLowerCase()))
    ) {
      return;
    }

    // Allow '+' ONLY as the very first character if not already present
    if (e.key === "+" && e.currentTarget.selectionStart === 0 && !newPhone.includes("+")) {
      return;
    }

    // Strictly block non-numeric characters (text, letters, symbols)
    if (!/^[0-9]$/.test(e.key)) {
      e.preventDefault();
    }
  };

  // Start new conversation
  const handleCreateNewConversation = async (e: React.FormEvent) => {
    e.preventDefault();
    const validation = validatePhone(newPhone);
    if (!validation.isValid) {
      setPhoneError(validation.error || "Please enter a valid phone number");
      return;
    }

    if (creatingConv) return;
    setCreatingConv(true);
    setPhoneError(null);

    const formattedPhone = validation.formatted || newPhone.trim();

    try {
      const res = await fetch("/api/sms/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phone: formattedPhone,
          displayName: newName.trim() || null,
          interest_level: newStage,
          notes: newNotes.trim() || null,
        }),
      });

      const data = await res.json();
      if (data.ok) {
        setShowNewModal(false);
        setNewPhone("");
        setNewName("");
        setNewNotes("");
        setPhoneError(null);
        setDetectedCountry(null);
        setNewStage("prospect");
        await fetchConversations();
        if (data.conversationId) {
          setActiveConvId(data.conversationId);
        }
      } else {
        alert(data.message || "Failed to create conversation");
      }
    } catch (err) {
      alert("Error creating conversation");
    } finally {
      setCreatingConv(false);
    }
  };

  // Update conversation status / stage (prospect, cold outreach, lead)
  const handleUpdateStatus = async (convId: string, newStatus: string) => {
    // Optimistic UI update
    setConversations((prev) =>
      prev.map((c) => (c.id === convId ? { ...c, interest_level: newStatus } : c))
    );

    try {
      await fetch("/api/sms/conversations", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: convId,
          interest_level: newStatus,
        }),
      });
    } catch (err) {
      console.error("Failed to update status", err);
    }
  };

  // Delete conversation or message handler
  const handleConfirmDelete = async () => {
    if (!confirmDeleteModal) return;
    if (!isSuperadmin) {
      alert("Delete action is restricted to Super Admin.");
      setConfirmDeleteModal(null);
      return;
    }
    setDeleting(true);

    try {
      if (confirmDeleteModal.type === "conversation") {
        const convId = confirmDeleteModal.id;
        // Optimistic UI update
        setConversations((prev) => prev.filter((c) => c.id !== convId));
        if (activeConvId === convId) {
          const remaining = conversations.filter((c) => c.id !== convId);
          setActiveConvId(remaining.length > 0 ? remaining[0].id : null);
        }

        const res = await fetch(`/api/sms/conversations?conversationId=${convId}`, {
          method: "DELETE",
        });
        const data = await res.json();
        if (!data.ok) {
          console.error("Delete conversation error:", data.error || data.message);
        }
      } else if (confirmDeleteModal.type === "message") {
        const msgId = confirmDeleteModal.id;
        // Optimistic UI update
        setMessages((prev) => prev.filter((m) => m.id !== msgId));

        const res = await fetch(`/api/sms/messages?messageId=${msgId}`, {
          method: "DELETE",
        });
        const data = await res.json();
        if (!data.ok) {
          console.error("Delete message error:", data.error || data.message);
        }
      }
    } catch (err) {
      console.error("Error during deletion:", err);
    } finally {
      setDeleting(false);
      setConfirmDeleteModal(null);
    }
  };

  // Character, segment and cost calculations for composer
  const charCount = inputText.length;
  const activeRecipientPhone = activeConv?.contacts?.phone_e164 || "";
  const activeCost = calculateSmsCost(inputText, activeRecipientPhone);

  // Filter conversations
  const filteredConversations = conversations.filter((c) => {
    const q = searchQuery.toLowerCase();
    const phone = c.contacts?.phone_e164?.toLowerCase() || "";
    const name = c.contacts?.display_name?.toLowerCase() || "";
    const tag = (c.interest_level || "").toLowerCase();
    return phone.includes(q) || name.includes(q) || tag.includes(q);
  });

  return (
    <div className="flex h-screen w-full bg-white text-slate-800 font-sans antialiased overflow-hidden">
      {/* VERTICAL NAVBAR */}
      <AdminSidebar active="inbox" />

      {/* MAIN CONTAINER */}
      <div className="flex-1 flex flex-col h-full min-w-0 overflow-hidden bg-slate-50/50">
        {/* TOP SECTIONS NAVBAR: 1. Individual | 2. Upload Format | 3. Bulk */}
        <header className="bg-white border-b border-slate-200/90 shrink-0 px-4 sm:px-6 py-2.5 z-20 flex flex-wrap items-center justify-between gap-3 shadow-2xs">
          <div className="flex items-center gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-black text-slate-900 tracking-tight flex items-center gap-2">
                  <span>SMS Portal</span>
                  <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block animate-pulse"></span>
                </h1>
                <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                  Live
                </span>
              </div>
              <p className="text-[11px] text-slate-400 hidden sm:block">
                Individual two-way chat, saved SMS templates & bulk campaigns
              </p>
            </div>
          </div>

          {/* 3 SECTIONS TABS: 1. Individual | 2. Templates | 3. Bulk */}
          <div className="flex items-center p-1 bg-slate-100 rounded-xl border border-slate-200/80">
            <button
              type="button"
              onClick={() => setActiveSection("individual")}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                activeSection === "individual"
                  ? "bg-white text-emerald-800 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <MessageSquare size={14} className={activeSection === "individual" ? "text-emerald-600" : "text-slate-400"} />
              <span>Individual</span>
              {conversations.length > 0 && (
                <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-bold ${
                  activeSection === "individual" ? "bg-emerald-100 text-emerald-800" : "bg-slate-200 text-slate-600"
                }`}>
                  {conversations.length}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveSection("templates")}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                activeSection === "templates"
                  ? "bg-white text-emerald-800 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <Bookmark size={14} className={activeSection === "templates" ? "text-emerald-600" : "text-slate-400"} />
              <span>Templates</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveSection("bulk")}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                activeSection === "bulk"
                  ? "bg-white text-emerald-800 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <UploadCloud size={14} className={activeSection === "bulk" ? "text-emerald-600" : "text-slate-400"} />
              <span>Bulk</span>
            </button>
          </div>
        </header>

        {/* SECTION 1: INDIVIDUAL */}
        <div className={activeSection === "individual" ? "flex-1 flex h-full min-w-0 overflow-hidden" : "hidden"}>
            {/* CONVERSATIONS LIST */}
            <div className={`${
              activeConvId ? "hidden md:flex" : "flex"
            } w-full md:w-80 lg:w-96 border-r border-slate-200 flex-col bg-slate-50 shrink-0 h-full pb-16 md:pb-0`}>
        {/* Top Header */}
        <div className="p-3.5 px-4 border-b border-slate-200 bg-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div>
              <h1 className="text-base font-bold text-slate-900 tracking-tight flex items-center gap-2">
                <span>Messages</span>
                <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block animate-pulse"></span>
              </h1>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="text-[11px] font-medium text-slate-400">Line:</span>
                <div className="relative inline-flex items-center">
                  <select
                    value={isCustomSender ? "custom" : selectedFromNumber}
                    onChange={(e) => {
                      if (e.target.value === "custom") {
                        setIsCustomSender(true);
                      } else {
                        setIsCustomSender(false);
                        setSelectedFromNumber(e.target.value);
                      }
                    }}
                    className="text-[11px] font-semibold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200/90 rounded-md pl-1.5 pr-5 py-0.5 appearance-none focus:outline-none cursor-pointer transition shadow-2xs max-w-[155px] truncate"
                    title="Select SMS Sender Line"
                  >
                    {availableLines.map((line) => (
                      <option key={line.number} value={line.number}>
                        {line.flag} {line.formatted}
                      </option>
                    ))}
                    <option value="custom">✏️ Custom...</option>
                  </select>
                  <ChevronDown size={11} className="text-emerald-700 absolute right-1 pointer-events-none" />
                </div>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleSyncTelnyx(false)}
              disabled={syncingTelnyx}
              className="w-8 h-8 hover:bg-slate-100 text-slate-500 hover:text-emerald-600 rounded-full transition-colors flex items-center justify-center cursor-pointer disabled:opacity-50"
              title="Sync Telnyx Outbound SMS to Inbox"
            >
              <RefreshCw size={15} className={syncingTelnyx ? "animate-spin text-emerald-600" : ""} />
            </button>
            <Link
              href="/admin/calls"
              className="w-8 h-8 hover:bg-slate-100 text-slate-500 hover:text-emerald-600 rounded-full transition-colors flex items-center justify-center cursor-pointer"
              title="Open Calls & Softphone in Superadmin"
            >
              <Phone size={16} />
            </Link>
            <button
              onClick={() => setShowNewModal(true)}
              className="w-8 h-8 bg-emerald-600 hover:bg-emerald-700 text-white rounded-full transition-colors flex items-center justify-center shadow-xs cursor-pointer"
              title="Start New Conversation"
            >
              <Plus size={18} />
            </button>
          </div>
        </div>

        {/* Search Bar */}
        <div className="p-2.5 px-3 bg-white border-b border-slate-200">
          <div className="relative">
            <Search className="absolute left-3 top-2.5 text-slate-400" size={14} />
            <input
              type="text"
              placeholder="Search messages or phone..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-slate-100/80 border border-slate-200/80 rounded-xl pl-8 pr-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-emerald-500 focus:bg-white transition-all"
            />
          </div>
        </div>

        {/* Conversation List Scroll Area */}
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {loadingConv ? (
            <div className="p-10 text-center text-slate-400 text-xs flex flex-col items-center gap-2">
              <RefreshCw className="animate-spin text-emerald-600" size={20} />
              Loading conversations...
            </div>
          ) : filteredConversations.length === 0 ? (
            <div className="p-10 text-center text-slate-400 text-xs">
              No conversations yet. Click <span className="text-emerald-600 font-bold">+</span> to start.
            </div>
          ) : (
            filteredConversations.map((conv) => {
              const isActive = conv.id === activeConvId;
              const contact = conv.contacts;
              return (
                <div
                  key={conv.id}
                  onClick={() => {
                    setActiveConvId(conv.id);
                    setSelectedTemplateId("");
                  }}
                  className={`p-3.5 cursor-pointer transition-colors flex items-start gap-3 group relative ${
                    isActive
                      ? "bg-emerald-50/80 border-l-4 border-emerald-600"
                      : "hover:bg-slate-100/70"
                  }`}
                >
                  <div className="w-10 h-10 rounded-full bg-white border border-slate-200 flex items-center justify-center text-slate-600 shrink-0 font-semibold text-xs shadow-xs">
                    {contact?.display_name && contact.display_name !== contact.phone_e164
                      ? contact.display_name.charAt(0).toUpperCase()
                      : <User size={16} className="text-slate-400" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between mb-0.5">
                      <span className="text-xs font-semibold text-slate-900 truncate">
                        {contact?.display_name && contact.display_name !== contact.phone_e164
                          ? contact.display_name
                          : contact?.phone_e164 || "Unknown Contact"}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenEditContact(conv);
                          }}
                          className="opacity-0 group-hover:opacity-100 p-1 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-md transition-all cursor-pointer"
                          title="Edit contact name"
                        >
                          <Edit2 size={12} />
                        </button>
                        {isSuperadmin && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmDeleteModal({
                                isOpen: true,
                                type: "conversation",
                                id: conv.id,
                                label: contact?.display_name || contact?.phone_e164 || "this conversation",
                              });
                            }}
                            className="opacity-0 group-hover:opacity-100 p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-md transition-all cursor-pointer"
                            title="Delete conversation (Super Admin only)"
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                        <span className="text-[10px] text-slate-400 font-medium">
                          {new Date(conv.last_message_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] text-slate-500 truncate">
                        {contact?.phone_e164}
                      </span>
                      {conv.unread_count > 0 && (
                        <span className="px-1.5 py-0.2 text-[10px] bg-emerald-600 text-white font-bold rounded-full shrink-0">
                          {conv.unread_count}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                      {conv.interest_level && (
                        <span className={`text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                          conv.interest_level === "lead"
                            ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                            : conv.interest_level === "cold outreach"
                            ? "bg-amber-50 text-amber-700 border-amber-200"
                            : "bg-blue-50 text-blue-700 border-blue-200"
                        }`}>
                          {conv.interest_level}
                        </span>
                      )}
                      {(() => {
                        const rawPhone = contact?.phone_e164 || "";
                        const cDigits = rawPhone.replace(/\D/g, "");
                        const convCampaign = conv.summary || conv.campaign_name || phoneToCampaignMap[rawPhone] || phoneToCampaignMap[cDigits] || null;
                        if (!convCampaign) return null;
                        return (
                          <span
                            className="inline-flex items-center gap-1 text-[9px] font-bold text-purple-700 bg-purple-50 px-1.5 py-0.5 rounded border border-purple-200/90 max-w-[140px] truncate shadow-2xs"
                            title={`Origin: Bulk Campaign ${convCampaign}`}
                          >
                            <Megaphone size={8} className="text-purple-600 shrink-0" />
                            <span className="truncate">{convCampaign}</span>
                          </span>
                        );
                      })()}
                      {contact?.do_not_text && (
                        <span className="text-[9px] text-rose-600 bg-rose-50 px-1.5 py-0.5 rounded border border-rose-200 font-semibold">
                          OPTED OUT
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* RIGHT MAIN CHAT AREA */}
      <div className={`${
        !activeConvId ? "hidden md:flex" : "flex"
      } flex-1 min-w-0 flex-col bg-white h-full relative overflow-hidden`}>
        {activeConv ? (
          <>
            {/* Header */}
            <div className="p-2.5 md:p-3.5 md:px-6 border-b border-slate-200 bg-white flex items-center justify-between shadow-xs z-10 shrink-0 gap-2">
              <div className="flex items-center gap-2 md:gap-3 min-w-0">
                {/* Mobile Back Button like iMessage / WhatsApp */}
                <button
                  onClick={() => setActiveConvId(null)}
                  className="md:hidden flex items-center gap-0.5 text-emerald-600 hover:text-emerald-700 font-semibold text-xs py-1 px-1.5 -ml-1.5 rounded-lg hover:bg-emerald-50 transition-colors cursor-pointer shrink-0"
                  title="Back to Messages"
                >
                  <ChevronLeft size={20} />
                  <span>Messages</span>
                </button>

                <div className="w-8 h-8 md:w-10 md:h-10 rounded-full bg-emerald-100/80 border border-emerald-200 flex items-center justify-center text-emerald-800 font-bold text-xs md:text-sm shrink-0">
                  {activeConv.contacts?.display_name && activeConv.contacts.display_name !== activeConv.contacts.phone_e164
                    ? activeConv.contacts.display_name.charAt(0).toUpperCase()
                    : <Phone size={14} />}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <h2 className="text-xs md:text-sm font-bold text-slate-900 truncate">
                      {activeConv.contacts?.display_name || activeConv.contacts?.phone_e164}
                    </h2>
                    <button
                      type="button"
                      onClick={() => handleOpenEditContact(activeConv)}
                      className="p-1 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-md transition-colors cursor-pointer shrink-0"
                      title="Edit contact name"
                    >
                      <Edit2 size={12} />
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-500 font-medium truncate">
                    {activeConv.contacts?.phone_e164}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {/* Bulk Campaign Origin Pill (placed prominently near the outreach stage dropdown) */}
                {(() => {
                  const rawPhone = activeConv.contacts?.phone_e164 || "";
                  const cDigits = rawPhone.replace(/\D/g, "");
                  const fromMsgs = messages
                    .map((m) => m.campaign_name || resolveMessageCampaign(m, rawPhone))
                    .find(Boolean);
                  const activeCampaign = activeConv.summary || activeConv.campaign_name || fromMsgs || phoneToCampaignMap[rawPhone] || phoneToCampaignMap[cDigits] || null;
                  if (!activeCampaign) return null;
                  return (
                    <div
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] md:text-xs font-bold bg-purple-100 text-purple-900 border border-purple-300 shadow-2xs shrink-0"
                      title={`This contact was sourced from Bulk Campaign: ${activeCampaign}`}
                    >
                      <Megaphone size={12} className="text-purple-700 shrink-0" />
                      <span className="font-semibold text-purple-700">Campaign:</span>
                      <span className="truncate max-w-[130px] sm:max-w-[190px] md:max-w-[250px] font-black text-purple-950">
                        {activeCampaign}
                      </span>
                    </div>
                  );
                })()}

                {/* Stage Pill Dropdown */}
                <div className="relative inline-flex items-center">
                  <select
                    value={activeConv.interest_level || "cold outreach"}
                    onChange={(e) => handleUpdateStatus(activeConv.id, e.target.value)}
                    className={`text-[9px] md:text-[10px] font-bold uppercase tracking-wider pl-2.5 pr-5 md:pl-3 md:pr-6 py-1 rounded-full border cursor-pointer outline-none transition-all appearance-none shadow-2xs ${
                      activeConv.interest_level === "lead"
                        ? "bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-emerald-100"
                        : activeConv.interest_level === "prospect"
                        ? "bg-blue-50 text-blue-700 border-blue-300 hover:bg-blue-100"
                        : "bg-amber-50 text-amber-700 border-amber-300 hover:bg-amber-100"
                    }`}
                    title="Change stage"
                  >
                    <option value="prospect">Prospect</option>
                    <option value="cold outreach">Cold Outreach</option>
                    <option value="lead">Lead</option>
                  </select>
                  <ChevronDown size={10} className="pointer-events-none absolute right-1.5 text-slate-500" />
                </div>

                {/* Call Contact via Superadmin Softphone */}
                <Link
                  href={`/admin/calls?to=${encodeURIComponent(activeConv.contacts?.phone_e164 || "")}`}
                  className="p-1.5 hover:bg-emerald-50 text-emerald-600 rounded-full border border-emerald-200 transition-colors flex items-center justify-center cursor-pointer shrink-0"
                  title="Call contact via Superadmin Softphone"
                >
                  <Phone size={13} />
                </Link>

                {/* Delete Chat Button (Super Admin only) */}
                {isSuperadmin && (
                  <button
                    type="button"
                    onClick={() =>
                      setConfirmDeleteModal({
                        isOpen: true,
                        type: "conversation",
                        id: activeConv.id,
                        label: activeConv.contacts?.display_name || activeConv.contacts?.phone_e164 || "this chat",
                      })
                    }
                    className="p-1.5 hover:bg-rose-50 text-slate-400 hover:text-rose-600 rounded-full border border-slate-200 hover:border-rose-300 transition-colors flex items-center justify-center cursor-pointer shrink-0"
                    title="Delete Chat Thread (Super Admin only)"
                  >
                    <Trash2 size={13} />
                  </button>
                )}

                {activeConv.contacts?.do_not_text && (
                  <div className="flex items-center gap-1 px-2 py-0.5 md:px-3 md:py-1 bg-rose-50 border border-rose-200 rounded-full text-rose-700 text-[10px] md:text-xs font-semibold shrink-0">
                    <ShieldAlert size={13} />
                    <span className="hidden sm:inline">Opted Out</span>
                  </div>
                )}
              </div>
            </div>

            {/* Error Banner */}
            {errorBanner && (
              <div className="bg-rose-50 border-b border-rose-200 px-4 md:px-6 py-2.5 text-rose-700 text-xs flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2">
                  <AlertCircle size={15} className="text-rose-600 shrink-0" />
                  <span className="font-medium">{errorBanner}</span>
                </div>
                <button
                  onClick={() => setErrorBanner(null)}
                  className="text-rose-600 hover:text-rose-800 font-bold text-xs underline cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}

            {/* Scheduled Success Toast */}
            {scheduledSuccessToast && (
              <div className="bg-purple-50 border-b border-purple-200 px-4 md:px-6 py-2.5 text-purple-900 text-xs flex items-center justify-between shrink-0 animate-in fade-in">
                <div className="flex items-center gap-2">
                  <Calendar size={15} className="text-purple-600 shrink-0" />
                  <span className="font-semibold">{scheduledSuccessToast}</span>
                </div>
                <button
                  onClick={() => setScheduledSuccessToast(null)}
                  className="text-purple-600 hover:text-purple-800 p-0.5 rounded transition cursor-pointer"
                  title="Dismiss"
                >
                  <X size={14} />
                </button>
              </div>
            )}

            {/* Messages Scroll Area - FIXED INTERNAL SCROLLING */}
            <div 
              ref={messagesContainerRef}
              className="flex-1 overflow-y-auto p-3.5 md:p-6 space-y-3.5 bg-slate-50/50"
            >
              {loadingMessages ? (
                <div className="h-full flex items-center justify-center text-slate-400 text-xs">
                  <RefreshCw className="animate-spin text-emerald-600 mr-2" size={16} />
                  Loading message history...
                </div>
              ) : messages.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-slate-400 text-xs">
                  <MessageSquare size={36} className="mb-2 text-slate-300" />
                  No messages yet. Send your first SMS below!
                </div>
              ) : (
                messages.map((msg) => {
                  const isOutbound = msg.direction === "outbound";
                  const isInternalNote = msg.body?.startsWith("📝 Note:");
                  const rawText = (msg as any).raw_body || msg.body || "";
                  const matchSender = rawText.match(/<!--sent_by:(.*?)-->/);
                  const senderName =
                    msg.sender_name ||
                    (matchSender ? matchSender[1].trim() : null) ||
                    (isOutbound ? (currentUser?.display_name && currentUser.display_name !== "Spyke super admin" ? currentUser.display_name : "Tushar rawat") : null);
                  const campaignName = resolveMessageCampaign(msg, activeConv?.contacts?.phone_e164);
                  const cleanBody = msg.body
                    ? msg.body
                        .replace(/\n?<!--sent_by:(.*?)-->/g, "")
                        .replace(/\n?<!--bulk_campaign:(.*?)-->/g, "")
                        .trim()
                    : "";

                  {/* Scheduled Individual SMS Card */}
                  if (msg.status === "scheduled") {
                    return (
                      <div key={msg.id} className="flex flex-col items-end my-2 w-full animate-in fade-in slide-in-from-bottom-1 duration-200">
                        <div className="max-w-[85%] sm:max-w-[70%] md:max-w-[55%] bg-purple-50/90 border border-purple-200/90 rounded-2xl rounded-br-xs p-3.5 shadow-xs">
                          <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-purple-100">
                            <div className="flex items-center gap-1.5 text-purple-800 font-bold text-[11px]">
                              <Calendar size={13} className="text-purple-600 shrink-0" />
                              <span>SCHEDULED SMS</span>
                            </div>
                            <span className="text-[10px] font-semibold text-purple-700 bg-purple-100/80 px-2 py-0.5 rounded-full border border-purple-200">
                              {SCHEDULE_TIMEZONES.find((t) => t.value === msg.scheduled_timezone)?.short || msg.scheduled_timezone || "CT"}
                            </span>
                          </div>

                          <p className="whitespace-pre-wrap break-all [overflow-wrap:anywhere] text-slate-800 text-xs md:text-sm select-text mb-2.5 leading-relaxed font-normal">
                            {cleanBody}
                          </p>

                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-purple-100/70 text-[10.5px]">
                            <div className="text-purple-900 font-medium flex items-center gap-1.5 flex-wrap">
                              <div className="flex items-center gap-1">
                                <Clock size={11} className="text-purple-600 shrink-0" />
                                <span>{msg.scheduled_display || (msg.scheduled_for ? new Date(msg.scheduled_for).toLocaleString() : "Pending delivery")}</span>
                              </div>
                              {senderName && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9.5px] font-semibold bg-purple-100/90 text-purple-800 border border-purple-200">
                                  <span>👤</span>
                                  <span>{senderName}</span>
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleSendScheduledNow(msg.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 bg-purple-600 hover:bg-purple-700 text-white rounded-lg font-bold text-[10px] transition-colors shadow-2xs cursor-pointer"
                                title="Send this message right now instead of waiting"
                              >
                                <Play size={10} className="fill-current" />
                                <span>Send Now</span>
                              </button>
                              {isSuperadmin && (
                                <button
                                  type="button"
                                  onClick={() => handleCancelScheduled(msg.id)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 bg-white hover:bg-rose-50 text-rose-600 border border-purple-200 hover:border-rose-300 rounded-lg font-semibold text-[10px] transition-colors cursor-pointer"
                                  title="Cancel and delete this scheduled message (Super Admin only)"
                                >
                                  <Trash2 size={10} />
                                  <span>Cancel</span>
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  if (isInternalNote) {
                    return (
                      <div key={msg.id} className="flex flex-col items-center my-2 w-full">
                        <div className="bg-amber-50 border border-amber-200/90 text-amber-900 rounded-2xl px-4 py-2.5 text-xs max-w-[90%] sm:max-w-[75%] shadow-xs flex items-start gap-2.5">
                          <span className="text-base shrink-0 select-none">📝</span>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between mb-0.5">
                              <span className="font-bold text-[10px] uppercase tracking-wider text-amber-800">Contact Note</span>
                              <span className="text-[10px] text-amber-600 font-medium">
                                {new Date(msg.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                              </span>
                            </div>
                            <p className="whitespace-pre-wrap break-words text-amber-950 font-medium leading-relaxed">
                              {msg.body.replace(/^📝 Note:\s*/, "")}
                            </p>
                          </div>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col group relative ${isOutbound ? "items-end" : "items-start"}`}
                    >
                      <div
                        className={`max-w-[85%] sm:max-w-[70%] md:max-w-[55%] rounded-2xl px-3.5 py-2 md:px-4 md:py-2.5 text-xs md:text-sm leading-relaxed ${
                          isOutbound
                            ? "bg-emerald-600 text-white rounded-br-xs shadow-xs"
                            : "bg-white text-slate-800 rounded-bl-xs border border-slate-200/80 shadow-xs"
                        }`}
                      >
                        <p className="whitespace-pre-wrap break-all [overflow-wrap:anywhere] select-text">{cleanBody}</p>
                      </div>

                      {/* Timestamp & Sender Attribution & Status & Cost Breakdown & Delete Message */}
                      <div className="flex items-center gap-1.5 mt-1 px-1 text-[10px] text-slate-400 font-medium flex-wrap justify-end">
                        <span>
                          {new Date(msg.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </span>

                        {isOutbound && (
                          <>
                            {senderName && (
                              <span
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[9.5px] font-semibold bg-slate-100 text-slate-800 border border-slate-300 shadow-2xs"
                                title={`Sent by ${senderName}`}
                              >
                                <span className="text-slate-500">👤</span>
                                <span>{senderName}</span>
                              </span>
                            )}

                            <span className="flex items-center gap-0.5 ml-0.5">
                              {msg.status === "pending" && <Clock size={11} className="text-amber-500" />}
                              {msg.status === "accepted" && <Check size={11} className="text-slate-400" />}
                              {msg.status === "sent" && <Check size={11} className="text-blue-500" />}
                              {msg.status === "delivered" && <CheckCheck size={12} className="text-emerald-600" />}
                              {msg.status === "failed" && <AlertCircle size={11} className="text-rose-500" />}
                              <span className="capitalize">{msg.status}</span>
                            </span>

                            {/* Accurate Money / Cost Breakdown */}
                            {(() => {
                              const targetPhone = msg.to_number || activeConv?.contacts?.phone_e164 || "";
                              const cost = calculateSmsCost(cleanBody, targetPhone);
                              return (
                                <span
                                  className={`inline-flex items-center gap-1 ml-1 px-1.5 py-0.5 rounded text-[9.5px] font-semibold tracking-tight shadow-2xs ${
                                    cost.isIndia
                                      ? "bg-amber-50 text-amber-900 border border-amber-200/90"
                                      : "bg-slate-100 text-slate-600 border border-slate-200/90"
                                  }`}
                                  title={`Telnyx SMS Cost Breakdown: ${cost.billedSegments} segment(s) @ $${cost.ratePerSegment}/seg ${cost.isIndia ? `(₹${cost.inrEstimate})` : ""}`}
                                >
                                  <Coins size={9} className={cost.isIndia ? "text-amber-600 shrink-0" : "text-slate-400 shrink-0"} />
                                  <span>
                                    {cost.isIndia
                                      ? `~$${cost.totalCostUsd} (₹${cost.inrEstimate})`
                                      : `~$${cost.totalCostUsd}`}
                                  </span>
                                  <span className="text-[8.5px] opacity-75">
                                    • {cost.billedSegments} {cost.billedSegments === 1 ? "seg" : "segs"}
                                  </span>
                                </span>
                              );
                            })()}
                          </>
                        )}

                        {isSuperadmin && (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteModal({ isOpen: true, type: "message", id: msg.id })}
                            className="opacity-0 group-hover:opacity-100 hover:text-rose-500 transition-opacity p-0.5 cursor-pointer ml-0.5"
                            title="Delete message (Super Admin only)"
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Native Phone Messages Style Composer */}
            <div className="p-2.5 sm:p-3 md:p-4 bg-white border-t border-slate-200 shrink-0 pb-16 md:pb-4">
              <form onSubmit={handleSendMessage} className="space-y-2">
                {/* Sender Line & Template Selector in Composer */}
                <div className="flex items-center justify-between px-1 text-[11px] gap-2 flex-wrap">
                  <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
                    {/* From Line Selector */}
                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-400 font-medium">From:</span>
                      <div className="relative inline-flex items-center">
                        <select
                          value={isCustomSender ? "custom" : selectedFromNumber}
                          onChange={(e) => {
                            if (e.target.value === "custom") {
                              setIsCustomSender(true);
                            } else {
                              setIsCustomSender(false);
                              setSelectedFromNumber(e.target.value);
                            }
                          }}
                          className="text-[11px] font-semibold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200/90 rounded-md pl-2 pr-5 py-0.5 appearance-none focus:outline-none cursor-pointer transition shadow-2xs"
                          title="Choose number to send from"
                        >
                          {availableLines.map((line) => (
                            <option key={line.number} value={line.number}>
                              {line.flag} {line.label} — {line.formatted}
                            </option>
                          ))}
                          <option value="custom">✏️ Custom Sender Number...</option>
                        </select>
                        <ChevronDown size={11} className="text-emerald-700 absolute right-1.5 pointer-events-none" />
                      </div>
                    </div>

                    {/* Template Selector Dropdown */}
                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-400 font-medium flex items-center gap-1">
                        <Bookmark size={11} className="text-purple-600" />
                        Template:
                      </span>
                      <div className="relative inline-flex items-center">
                        <select
                          value={selectedTemplateId}
                          onChange={(e) => handleSelectTemplate(e.target.value)}
                          className="text-[11px] font-semibold text-purple-900 bg-purple-50 hover:bg-purple-100 border border-purple-200/90 rounded-md pl-2 pr-5 py-0.5 appearance-none focus:outline-none cursor-pointer transition shadow-2xs max-w-[190px] sm:max-w-[250px] truncate"
                          title="Choose a template to automatically type in message text box"
                        >
                          <option value="">📋 Choose template...</option>
                          {smsTemplates.map((tpl) => (
                            <option key={tpl.id} value={tpl.id}>
                              {tpl.name}
                            </option>
                          ))}
                        </select>
                        <ChevronDown size={11} className="text-purple-700 absolute right-1.5 pointer-events-none" />
                      </div>

                      {selectedTemplateId && (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedTemplateId("");
                            setInputText("");
                            if (messageTextareaRef.current) {
                              messageTextareaRef.current.style.height = "auto";
                            }
                          }}
                          className="text-[10px] text-slate-400 hover:text-rose-500 cursor-pointer p-0.5 transition"
                          title="Clear template text"
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  <span className="hidden sm:inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200 shrink-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                    {availableLines.find((l) => l.number === selectedFromNumber)?.badge || "Active Line"}
                  </span>
                </div>

                {isCustomSender && (
                  <div className="px-1">
                    <input
                      type="text"
                      placeholder="Custom sender number (e.g. +12025550143)..."
                      value={customSenderInput}
                      onChange={(e) => {
                        setCustomSenderInput(e.target.value);
                        setSelectedFromNumber(e.target.value);
                      }}
                      className="w-full bg-slate-50 border border-emerald-300 rounded-xl px-3 py-1.5 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                    />
                  </div>
                )}

                {/* Scheduled Notice if active conversation has any scheduled messages */}
                {(() => {
                  const scheduledInThisConv = messages.filter((m) => m.status === "scheduled");
                  if (scheduledInThisConv.length === 0) return null;
                  return (
                    <div className="flex items-center justify-between px-3 py-1.5 bg-purple-50/80 border border-purple-200/80 rounded-xl text-[11px] text-purple-900">
                      <span className="flex items-center gap-1.5 font-medium">
                        <Calendar size={12} className="text-purple-600 shrink-0" />
                        <span>
                          <strong className="font-bold">{scheduledInThisConv.length}</strong> {scheduledInThisConv.length === 1 ? "message" : "messages"} scheduled for future delivery in this chat.
                        </span>
                      </span>
                      <span className="text-[9.5px] text-purple-700 bg-purple-100/90 px-2 py-0.5 rounded-full font-bold border border-purple-200 shrink-0">
                        Auto-dispatch active
                      </span>
                    </div>
                  );
                })()}

                {/* The Input Capsule */}
                <div className="flex items-end gap-1.5 bg-slate-100 hover:bg-slate-100/90 focus-within:bg-white focus-within:ring-2 focus-within:ring-emerald-500/20 border border-slate-200 focus-within:border-emerald-500 rounded-3xl p-1.5 pl-4 transition-all">
                  <textarea
                    ref={messageTextareaRef}
                    rows={1}
                    placeholder={
                      activeConv.contacts?.do_not_text
                        ? "Contact has opted out of SMS messages."
                        : "Text message..."
                    }
                    disabled={activeConv.contacts?.do_not_text || sending}
                    value={inputText}
                    onChange={(e) => {
                      setInputText(e.target.value);
                      if (selectedTemplateId) {
                        setSelectedTemplateId("");
                      }
                      e.target.style.height = "auto";
                      e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        handleSendMessage(e);
                      }
                    }}
                    className="flex-1 bg-transparent border-0 text-sm text-slate-800 placeholder-slate-400 focus:outline-none resize-none py-1.5 max-h-28 leading-snug"
                  />

                  {/* Schedule SMS Button */}
                  <button
                    type="button"
                    onClick={handleOpenScheduleModal}
                    disabled={!inputText.trim() || sending || activeConv.contacts?.do_not_text}
                    className="w-8 h-8 rounded-full bg-purple-100 hover:bg-purple-200 disabled:opacity-30 disabled:hover:bg-purple-100 text-purple-700 flex items-center justify-center shrink-0 transition-all shadow-2xs cursor-pointer mb-0.5 border border-purple-200"
                    title="Schedule this SMS for a specific date, time & timezone"
                  >
                    <Calendar size={14} />
                  </button>

                  {/* Immediate Send Button */}
                  <button
                    type="submit"
                    disabled={!inputText.trim() || sending || activeConv.contacts?.do_not_text}
                    className="w-8 h-8 rounded-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-30 disabled:hover:bg-emerald-600 text-white flex items-center justify-center shrink-0 transition-all shadow-xs cursor-pointer mb-0.5"
                    title="Send SMS immediately"
                  >
                    <Send size={14} className={inputText.trim() ? "translate-x-0.5" : ""} />
                  </button>
                </div>

                {/* Sub-bar with Live Cost & Segments Counter */}
                <div className="flex items-center justify-between px-3 text-[10px] text-slate-500 font-medium">
                  <div className="flex items-center gap-1.5">
                    <span>
                      {charCount} chars • {charCount === 0 ? 0 : activeCost.segmentCount} {activeCost.segmentCount === 1 ? "seg" : "segs"}
                    </span>
                    {activeCost.isUnicode && charCount > 0 && (
                      <span
                        className="text-amber-700 font-semibold text-[9px] bg-amber-50 px-1 py-0.5 rounded border border-amber-200"
                        title="Unicode characters (emojis or special characters) reduce segment size to 70 chars"
                      >
                        Unicode (70 char limit)
                      </span>
                    )}
                  </div>

                  <span className="text-emerald-800 font-semibold flex items-center gap-1">
                    <Coins size={11} className={activeCost.isIndia ? "text-amber-600" : "text-emerald-600"} />
                    {charCount === 0 ? (
                      <span className="flex items-center gap-1">
                        <span>Est: $0.0000</span>
                        <span className="text-[9.5px] text-slate-400 font-normal">
                          (Rate: {activeCost.isIndia ? "~$0.0680/seg · ₹5.68" : activeCost.isUS ? "~$0.0085/seg · ₹0.71" : "~$0.0850/seg"})
                        </span>
                        {activeCost.isIndia && (
                          <span className="text-[9px] font-bold text-amber-800 bg-amber-50 px-1 py-0.2 rounded border border-amber-200">
                            🇮🇳 IN
                          </span>
                        )}
                        {activeCost.isUS && (
                          <span className="text-[9px] font-bold text-blue-800 bg-blue-50 px-1 py-0.2 rounded border border-blue-200">
                            🇺🇸 US
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="flex items-center gap-1">
                        <span>Est: {activeCost.displayCost}</span>
                        {activeCost.isIndia && (
                          <span className="text-[9px] font-bold text-amber-800 bg-amber-50 px-1 py-0.2 rounded border border-amber-200">
                            🇮🇳 IN
                          </span>
                        )}
                        {activeCost.isUS && (
                          <span className="text-[9px] font-bold text-blue-800 bg-blue-50 px-1 py-0.2 rounded border border-blue-200">
                            🇺🇸 US
                          </span>
                        )}
                      </span>
                    )}
                  </span>
                </div>
              </form>
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-slate-400 text-sm bg-slate-50/40 p-6 text-center">
            <MessageSquare size={44} className="text-slate-300 mb-2" />
            <p className="font-semibold text-slate-600">Select a conversation or start a new one</p>
            <p className="text-xs text-slate-400 mt-0.5">Two-way manual SMS via Telnyx</p>
          </div>
        )}
      </div>
    </div>

        {/* SECTION 2: TEMPLATES */}
        <div className={activeSection === "templates" ? "flex-1 h-full overflow-y-auto" : "hidden"}>
          <SmsTemplatesManager
            onUseInBulk={(body) => {
              setAppliedDraftTemplate(body);
              setActiveSection("bulk");
            }}
          />
        </div>

        {/* SECTION 3: BULK */}
        <div className={activeSection === "bulk" ? "flex-1 h-full overflow-y-auto" : "hidden"}>
          <BulkSmsManager
            initialTemplate={appliedDraftTemplate}
            onOpenTemplates={() => setActiveSection("templates")}
            isSuperadmin={isSuperadmin}
            currentUser={currentUser}
          />
        </div>
      </div>

      {/* NEW CONVERSATION MODAL */}
      {showNewModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs z-50 flex items-center justify-center p-3 sm:p-4">
          <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-md p-5 sm:p-6 shadow-xl animate-in fade-in zoom-in-95 duration-150">
            <h3 className="text-base font-bold text-slate-900 mb-1">Start New SMS Conversation</h3>
            <p className="text-xs text-slate-500 mb-4">Enter a recipient number in international/US format (e.g. +12025550143)</p>

            <form onSubmit={handleCreateNewConversation} className="space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-semibold text-slate-700">Phone Number *</label>
                  {detectedCountry && (
                    <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                      {detectedCountry}
                    </span>
                  )}
                </div>
                <input
                  type="tel"
                  inputMode="tel"
                  required
                  placeholder="+919876543210 or 9876543210"
                  value={newPhone}
                  onKeyDown={handlePhoneKeyDown}
                  onChange={(e) => handlePhoneChange(e.target.value)}
                  className={`w-full bg-slate-50 border ${
                    phoneError ? "border-rose-400 focus:border-rose-500 focus:ring-1 focus:ring-rose-400" : "border-slate-300 focus:border-emerald-600"
                  } rounded-xl px-3.5 py-2.5 text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:bg-white transition-all`}
                />
                {phoneError ? (
                  <p className="text-[11px] font-medium text-rose-600 mt-1.5 flex items-center gap-1">
                    <AlertCircle size={12} className="shrink-0" />
                    <span>{phoneError}</span>
                  </p>
                ) : newPhone && !phoneError ? (
                  <p className="text-[11px] font-medium text-emerald-600 mt-1 flex items-center gap-1">
                    ✓ Valid number
                  </p>
                ) : null}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Contact Name (Optional)</label>
                <input
                  type="text"
                  placeholder="e.g. John Doe / HVAC Client"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-300 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:border-emerald-600 focus:bg-white transition-all"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Notes <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Lead inquiry details, property preferences or conversation notes..."
                  value={newNotes}
                  onChange={(e) => setNewNotes(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-300 rounded-xl px-3.5 py-2 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-emerald-600 focus:bg-white transition-all resize-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Send From Line</label>
                <div className="relative">
                  <select
                    value={isCustomSender ? "custom" : selectedFromNumber}
                    onChange={(e) => {
                      if (e.target.value === "custom") {
                        setIsCustomSender(true);
                      } else {
                        setIsCustomSender(false);
                        setSelectedFromNumber(e.target.value);
                      }
                    }}
                    className="w-full bg-slate-50 border border-slate-300 rounded-xl px-3.5 py-2.5 text-xs font-semibold text-slate-900 focus:outline-none focus:border-emerald-600 focus:bg-white transition-all appearance-none pr-8 cursor-pointer"
                  >
                    {availableLines.map((line) => (
                      <option key={line.number} value={line.number}>
                        {line.flag} {line.label} ({line.formatted})
                      </option>
                    ))}
                    <option value="custom">✏️ Custom Sender...</option>
                  </select>
                  <ChevronDown size={14} className="text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Stage / Category</label>
                <select
                  value={newStage}
                  onChange={(e) => setNewStage(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-300 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-emerald-600 focus:bg-white transition-all"
                >
                  <option value="prospect">Prospect</option>
                  <option value="cold outreach">Cold Outreach</option>
                  <option value="lead">Lead</option>
                </select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowNewModal(false);
                    setNewPhone("");
                    setNewName("");
                    setNewNotes("");
                    setPhoneError(null);
                    setDetectedCountry(null);
                  }}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!newPhone.trim() || !!phoneError || creatingConv}
                  className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl transition-colors shadow-xs cursor-pointer"
                >
                  {creatingConv ? "Creating..." : "Start Chat"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* EDIT CONTACT NAME MODAL */}
      {editingContactModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl p-5 md:p-6 max-w-sm w-full shadow-2xl border border-slate-200 animate-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                  <Edit2 size={16} />
                </div>
                <div>
                  <h3 className="text-sm md:text-base font-bold text-slate-900">Edit Contact Name</h3>
                  <p className="text-[11px] text-slate-500 font-mono">{editingContactModal.phone}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditingContactModal(null)}
                className="w-8 h-8 rounded-full hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-colors cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <form onSubmit={handleSaveContactName} className="mt-4 space-y-3.5">
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                  Contact Display Name
                </label>
                <input
                  type="text"
                  value={editContactNameInput}
                  onChange={(e) => setEditContactNameInput(e.target.value)}
                  placeholder="e.g. Navya, Prakash - USA, Marcus Vance"
                  required
                  autoFocus
                  className="w-full bg-slate-50 border border-slate-300 focus:border-emerald-600 focus:bg-white rounded-xl px-3.5 py-2.5 text-xs md:text-sm font-semibold text-slate-900 outline-none transition"
                />
                <p className="text-[10px] text-slate-400 mt-1 px-0.5">
                  This custom name will be saved and displayed across conversations & messages.
                </p>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditingContactModal(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingContactName || !editContactNameInput.trim()}
                  className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl transition shadow-xs cursor-pointer flex items-center gap-1.5"
                >
                  {savingContactName && <RefreshCw size={12} className="animate-spin" />}
                  <span>{savingContactName ? "Saving..." : "Save Name"}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* INDIVIDUAL SCHEDULE SMS MODAL */}
      {showScheduleModal && activeConv && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl p-5 md:p-6 max-w-lg w-full shadow-2xl border border-slate-200 animate-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center shrink-0">
                  <Calendar size={18} />
                </div>
                <div>
                  <h3 className="text-sm md:text-base font-bold text-slate-900">Schedule Individual SMS</h3>
                  <p className="text-[11px] text-slate-500">
                    To: <span className="font-semibold text-slate-700">{activeConv.contacts?.display_name || activeConv.contacts?.phone_e164}</span> ({activeConv.contacts?.phone_e164})
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowScheduleModal(false)}
                className="w-8 h-8 rounded-full hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-colors cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <form onSubmit={handleConfirmScheduleIndividualSms} className="mt-4 space-y-3.5">
              {/* Message text */}
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                  Message Content
                </label>
                <textarea
                  rows={3}
                  value={scheduleModalText}
                  onChange={(e) => setScheduleModalText(e.target.value)}
                  placeholder="Type your message to schedule..."
                  required
                  className="w-full bg-slate-50 border border-slate-200 focus:border-purple-500 focus:bg-white focus:ring-1 focus:ring-purple-500 rounded-xl p-3 text-xs md:text-sm text-slate-800 resize-none transition outline-none leading-relaxed"
                />
                <div className="flex items-center justify-between text-[10px] text-slate-400 mt-1 px-1">
                  <span>{scheduleModalText.length} characters</span>
                  <span>From: <strong className="text-slate-600">{selectedFromNumber}</strong></span>
                </div>
              </div>

              {/* Date & Time + Timezone Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1 flex items-center justify-between">
                    <span>Send Date & Time</span>
                    {isScheduledInPast(scheduleModalDateTime, scheduleModalTimezone) && (
                      <span className="text-[10px] font-bold text-rose-600 lowercase tracking-normal">⚠️ Past time not allowed</span>
                    )}
                  </label>
                  <div className="relative">
                    <input
                      type="datetime-local"
                      min={getMinDateTimeLocal(scheduleModalTimezone)}
                      value={scheduleModalDateTime}
                      onChange={(e) => setScheduleModalDateTime(e.target.value)}
                      required
                      className={`w-full bg-slate-50 border ${
                        isScheduledInPast(scheduleModalDateTime, scheduleModalTimezone)
                          ? "border-rose-400 focus:border-rose-500 focus:ring-rose-400 text-rose-900 bg-rose-50/30"
                          : "border-slate-200 focus:border-purple-500 text-slate-800"
                      } focus:bg-white focus:ring-1 rounded-xl px-3 py-2 text-xs font-semibold transition outline-none cursor-pointer`}
                    />
                    {isScheduledInPast(scheduleModalDateTime, scheduleModalTimezone) && (
                      <p className="text-[11px] font-bold text-rose-600 flex items-center gap-1 mt-1">
                        <AlertCircle size={12} className="shrink-0" />
                        <span>Past time is not allowed. Please select a future date & time.</span>
                      </p>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                    Target Timezone
                  </label>
                  <div className="relative inline-flex w-full items-center">
                    <select
                      value={scheduleModalTimezone}
                      onChange={(e) => setScheduleModalTimezone(e.target.value)}
                      className="w-full bg-slate-50 border border-slate-200 focus:border-purple-500 focus:bg-white focus:ring-1 focus:ring-purple-500 rounded-xl pl-3 pr-7 py-2 text-xs font-semibold text-slate-800 appearance-none transition outline-none cursor-pointer"
                    >
                      {SCHEDULE_TIMEZONES.map((tz) => (
                        <option key={tz.value} value={tz.value}>
                          {tz.label} ({tz.short})
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={12} className="text-slate-500 absolute right-2.5 pointer-events-none" />
                  </div>
                </div>
              </div>

              {/* Live Preview Summary Box */}
              {scheduleModalDateTime && (
                <div className="bg-purple-50 border border-purple-200 rounded-xl p-3 flex items-start gap-2.5 text-xs text-purple-950">
                  <Globe size={15} className="text-purple-600 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold block text-purple-900 text-[11px] uppercase tracking-wider">
                      Scheduled Delivery Time
                    </span>
                    <p className="mt-0.5 font-medium leading-relaxed">
                      {formatScheduleSummary(scheduleModalDateTime, scheduleModalTimezone)}
                    </p>
                  </div>
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowScheduleModal(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    !scheduleModalText.trim() ||
                    !scheduleModalDateTime ||
                    isScheduledInPast(scheduleModalDateTime, scheduleModalTimezone)
                  }
                  className="px-5 py-2.5 bg-purple-600 hover:bg-purple-700 disabled:opacity-50 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl transition shadow-xs cursor-pointer flex items-center gap-1.5"
                >
                  <Calendar size={13} />
                  <span>Confirm Schedule</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* DELETE CONFIRMATION MODAL */}
      {confirmDeleteModal?.isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-3xl p-6 max-w-sm w-full shadow-2xl border border-slate-200 animate-in zoom-in-95 duration-150">
            <div className="w-12 h-12 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center mx-auto mb-4">
              <Trash2 size={22} />
            </div>
            <h3 className="text-base font-bold text-slate-900 text-center mb-1.5">
              {confirmDeleteModal.type === "conversation" ? "Delete Conversation?" : "Delete Message?"}
            </h3>
            <p className="text-xs text-slate-500 text-center mb-6 leading-relaxed">
              {confirmDeleteModal.type === "conversation"
                ? `Are you sure you want to delete the chat with ${confirmDeleteModal.label || "this contact"}? All messages in this thread will be permanently deleted.`
                : "Are you sure you want to permanently delete this message?"}
            </p>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setConfirmDeleteModal(null)}
                disabled={deleting}
                className="flex-1 py-2.5 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={deleting}
                className="flex-1 py-2.5 px-4 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl transition shadow-xs cursor-pointer flex items-center justify-center gap-1.5"
              >
                {deleting && <RefreshCw size={13} className="animate-spin" />}
                <span>{deleting ? "Deleting..." : "Delete"}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function SmsInboxPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-screen items-center justify-center bg-white">
          <div className="w-6 h-6 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin"></div>
        </div>
      }
    >
      <SmsInboxContent />
    </Suspense>
  );
}
