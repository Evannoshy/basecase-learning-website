import { NextResponse } from 'next/server';
import { siteConfig } from '@/config/siteConfig';
import { validateEnquiryForm, type EnquiryFormData } from '@/lib/validation';
import {
  checkEnquiryRateLimit,
  generateSecureEnquiryId,
  inspectWebhookUrl,
  isAllowedRequestOrigin,
} from '@/lib/security';

const MAX_ENQUIRY_BODY_BYTES = 16_384;

/**
 * Interface contract for Enquiry API responses
 */
export interface EnquirySuccessResponse {
  success: true;
  status: 'DELIVERED';
  message: string;
  enquiryId: string;
}

export interface EnquiryPreviewResponse {
  success: false;
  status: 'BACKEND_NOT_CONFIGURED';
  message: string;
  previewPayload: EnquiryFormData & {
    enquiryId: string;
    submittedAt: string;
  };
}

export interface EnquiryValidationErrorResponse {
  success: false;
  status: 'VALIDATION_ERROR';
  message: string;
  errors: Partial<Record<keyof EnquiryFormData, string>>;
}

export interface EnquiryErrorResponse {
  success: false;
  status:
    | 'DELIVERY_FAILED'
    | 'INVALID_JSON'
    | 'METHOD_NOT_ALLOWED'
    | 'FORBIDDEN_ORIGIN'
    | 'UNSUPPORTED_MEDIA_TYPE'
    | 'PAYLOAD_TOO_LARGE'
    | 'RATE_LIMITED';
  message: string;
  upstreamStatus?: number;
}

export type EnquiryApiResponse =
  | EnquirySuccessResponse
  | EnquiryPreviewResponse
  | EnquiryValidationErrorResponse
  | EnquiryErrorResponse;

function jsonWithNoStore(
  body: EnquiryApiResponse,
  init: ResponseInit = {}
): NextResponse<EnquiryApiResponse> {
  const headers = new Headers(init.headers);
  headers.set('Cache-Control', 'no-store, max-age=0');
  headers.set('X-Content-Type-Options', 'nosniff');
  return NextResponse.json(body, { ...init, headers });
}

/**
 * POST /api/enquiry
 * Validates trial booking enquiry submissions and dispatches to active backend CRM/webhook,
 * or returns a transparent pre-launch preview notice if no backend is configured.
 */
export async function POST(
  request: Request
): Promise<NextResponse<EnquiryApiResponse>> {
  // 1. Origin / CSRF boundary check
  if (!isAllowedRequestOrigin(request, siteConfig.brand.url)) {
    return jsonWithNoStore(
      {
        success: false,
        status: 'FORBIDDEN_ORIGIN',
        message: 'Cross-origin enquiry submissions are not permitted.',
      },
      { status: 403 }
    );
  }

  // 2. Per-IP sliding-window rate limit
  const rateLimit = checkEnquiryRateLimit(request);
  if (!rateLimit.allowed) {
    return jsonWithNoStore(
      {
        success: false,
        status: 'RATE_LIMITED',
        message:
          'Too many enquiry attempts. Please wait a few minutes or contact us via WhatsApp.',
      },
      {
        status: 429,
        headers: {
          'Retry-After': String(rateLimit.retryAfterSeconds ?? 60),
        },
      }
    );
  }

  // 3. Enforce JSON content type
  const contentType = request.headers.get('content-type')?.toLowerCase() || '';
  if (!contentType.includes('application/json')) {
    return jsonWithNoStore(
      {
        success: false,
        status: 'UNSUPPORTED_MEDIA_TYPE',
        message: 'Requests must use Content-Type: application/json.',
      },
      { status: 415 }
    );
  }

  // 4. Enforce bounded body size before parsing JSON
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ENQUIRY_BODY_BYTES) {
    return jsonWithNoStore(
      {
        success: false,
        status: 'PAYLOAD_TOO_LARGE',
        message: 'Enquiry payload exceeds the maximum allowed size.',
      },
      { status: 413 }
    );
  }

  let rawBody: unknown;
  try {
    const rawText = await request.text();
    if (Buffer.byteLength(rawText, 'utf8') > MAX_ENQUIRY_BODY_BYTES) {
      return jsonWithNoStore(
        {
          success: false,
          status: 'PAYLOAD_TOO_LARGE',
          message: 'Enquiry payload exceeds the maximum allowed size.',
        },
        { status: 413 }
      );
    }
    rawBody = JSON.parse(rawText);
  } catch {
    return jsonWithNoStore(
      {
        success: false,
        status: 'INVALID_JSON',
        message: 'Malformed or invalid JSON in request body.',
      },
      { status: 400 }
    );
  }

  // 5. Validate payload using shared server/client validation rules
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return jsonWithNoStore(
      {
        success: false,
        status: 'VALIDATION_ERROR',
        message: 'Request body must be a valid JSON object.',
        errors: { parentName: 'Request body must be a valid JSON object.' },
      },
      { status: 400 }
    );
  }

  // Honeypot: bots fill the hidden website field. Pretend success, deliver nothing.
  const honeypotValue = (rawBody as { website?: unknown }).website;
  if (typeof honeypotValue === 'string' && honeypotValue.trim() !== '') {
    return jsonWithNoStore(
      {
        success: true,
        status: 'DELIVERED',
        message: 'Enquiry successfully delivered.',
        enquiryId: generateSecureEnquiryId(),
      },
      { status: 200 }
    );
  }

  const validation = validateEnquiryForm(rawBody as Partial<EnquiryFormData>);
  if (!validation.isValid || !validation.sanitizedData) {
    return jsonWithNoStore(
      {
        success: false,
        status: 'VALIDATION_ERROR',
        message:
          'Enquiry form validation failed. Please correct the highlighted errors.',
        errors: validation.errors,
      },
      { status: 400 }
    );
  }

  const sanitizedData = validation.sanitizedData;
  const enquiryId = generateSecureEnquiryId();
  const submittedAt = new Date().toISOString();

  // 6. Backend Safety Guard & Webhook SSRF Validation
  const webhookInspection = inspectWebhookUrl(process.env.ENQUIRY_WEBHOOK_URL);
  if (webhookInspection.status === 'unsafe') {
    console.error('[enquiry] Unsafe webhook URL rejected', {
      reason: webhookInspection.reason,
    });
    return jsonWithNoStore(
      {
        success: false,
        status: 'DELIVERY_FAILED',
        message:
          'The backend delivery configuration is invalid. Please contact us directly via WhatsApp or email.',
      },
      { status: 502 }
    );
  }

  const webhookUrl =
    webhookInspection.status === 'valid' ? webhookInspection.url : null;

  // Case A2: Resend email delivery (server-side API key)
  if (!webhookUrl && process.env.RESEND_API_KEY?.trim()) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    const to =
      process.env.ENQUIRY_TO_EMAIL?.trim() || siteConfig.brand.contact.email;
    const from =
      process.env.ENQUIRY_FROM_EMAIL?.trim() ||
      'BaseCase Enquiries <onboarding@resend.dev>';
    const isEmailContact = sanitizedData.contact.includes('@');
    const lines = [
      `Enquiry ID: ${enquiryId}`,
      `Submitted: ${submittedAt}`,
      `Parent / Guardian: ${sanitizedData.parentName}`,
      `Contact: ${sanitizedData.contact}`,
      `Student age: ${sanitizedData.studentAge}`,
      `Coding experience: ${sanitizedData.codingExperience}`,
      `Preferred course: ${sanitizedData.preferredCourse}`,
      `Notes: ${sanitizedData.notes || 'None provided'}`,
    ];
    try {
      const resendResponse = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.RESEND_API_KEY!.trim()}`,
        },
        body: JSON.stringify({
          from,
          to: [to],
          subject: `[BaseCase Trial Enquiry] ${sanitizedData.preferredCourse} - ${sanitizedData.parentName}`,
          text: lines.join('\n'),
          ...(isEmailContact ? { reply_to: sanitizedData.contact } : {}),
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (!resendResponse.ok) {
        const errText =
          typeof resendResponse.text === 'function'
            ? await resendResponse.text().catch(() => '')
            : '';
        console.error('[enquiry] Resend rejected request', {
          status: resendResponse.status,
          body: errText.slice(0, 500),
        });
        return jsonWithNoStore(
          {
            success: false,
            status: 'DELIVERY_FAILED',
            message:
              'The email service returned an error. Please contact us directly via WhatsApp or email.',
            upstreamStatus: resendResponse.status,
          },
          { status: 502 }
        );
      }
      return jsonWithNoStore(
        {
          success: true,
          status: 'DELIVERED',
          message: 'Enquiry successfully delivered.',
          enquiryId,
        },
        { status: 200 }
      );
    } catch (error: unknown) {
      clearTimeout(timeoutId);
      const isTimeout = error instanceof Error && error.name === 'AbortError';
      console.error('[enquiry] Resend request failed', {
        isTimeout,
        error: error instanceof Error ? error.message : String(error),
      });
      return jsonWithNoStore(
        {
          success: false,
          status: 'DELIVERY_FAILED',
          message: isTimeout
            ? 'Enquiry delivery request timed out. Please try again or reach out via WhatsApp.'
            : 'Unable to connect to the email service. Please try again or reach out via WhatsApp.',
        },
        { status: 502 }
      );
    }
  }

  // Case A: Pre-Launch Preview / Demo Mode (No active backend service configured)
  if (!webhookUrl) {
    const previewStatus =
      Number(process.env.ENQUIRY_PREVIEW_STATUS) ||
      (process.env.NODE_ENV === 'production' ? 503 : 200);
    return jsonWithNoStore(
      {
        success: false,
        status: 'BACKEND_NOT_CONFIGURED',
        message:
          'Enquiry validated successfully in Development/Pre-Launch Preview. No live backend service is connected.',
        previewPayload: {
          ...sanitizedData,
          enquiryId,
          submittedAt,
        },
      },
      { status: previewStatus }
    );
  }

  // Case B: Active Live Backend Delivery
  const outboundPayload = {
    enquiryId,
    submittedAt,
    _subject: `[BaseCase Trial Enquiry] ${sanitizedData.preferredCourse} - ${sanitizedData.parentName}`,
    _template: 'table',
    _captcha: 'false',
    recipientEmail: siteConfig.brand.contact.email,
    parentName: sanitizedData.parentName,
    contact: sanitizedData.contact,
    studentAge: sanitizedData.studentAge,
    codingExperience: sanitizedData.codingExperience,
    preferredCourse: sanitizedData.preferredCourse,
    notes: sanitizedData.notes || 'None provided',
    data: sanitizedData,
    source: 'basecase-learning-website',
    environment: process.env.NODE_ENV || 'development',
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  try {
    const backendResponse = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: siteConfig.brand.url,
        Referer: `${siteConfig.brand.url}/`,
        'X-Enquiry-Id': enquiryId,
        'User-Agent': 'BaseCaseLearning-Website/1.0',
      },
      body: JSON.stringify(outboundPayload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    let providerRejected = false;
    if (backendResponse.ok && typeof backendResponse.json === 'function') {
      try {
        const providerBody = (await backendResponse.json()) as {
          success?: boolean | string;
        } | null;
        if (
          providerBody &&
          (providerBody.success === false || providerBody.success === 'false')
        ) {
          providerRejected = true;
        }
      } catch {
        // Non-JSON 2xx responses from generic webhooks remain valid confirmations
      }
    }

    if (!backendResponse.ok || providerRejected) {
      return jsonWithNoStore(
        {
          success: false,
          status: 'DELIVERY_FAILED',
          message:
            'The backend delivery service returned an error. Please contact us directly via WhatsApp or email.',
          upstreamStatus: backendResponse.status,
        },
        { status: 502 }
      );
    }

    return jsonWithNoStore(
      {
        success: true,
        status: 'DELIVERED',
        message: 'Enquiry successfully delivered.',
        enquiryId,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    clearTimeout(timeoutId);
    const isTimeout = error instanceof Error && error.name === 'AbortError';

    return jsonWithNoStore(
      {
        success: false,
        status: 'DELIVERY_FAILED',
        message: isTimeout
          ? 'Enquiry delivery request timed out. Please try again or reach out via WhatsApp.'
          : 'Unable to connect to live delivery endpoint. Please try again or reach out via WhatsApp.',
      },
      { status: 502 }
    );
  }
}

/**
 * Handle non-POST methods with HTTP 405 Method Not Allowed
 */
export async function GET(): Promise<NextResponse<EnquiryApiResponse>> {
  return jsonWithNoStore(
    {
      success: false,
      status: 'METHOD_NOT_ALLOWED',
      message: 'Method Not Allowed. Enquiry submissions require HTTP POST.',
    },
    { status: 405, headers: { Allow: 'POST' } }
  );
}

export async function PUT(): Promise<NextResponse<EnquiryApiResponse>> {
  return GET();
}

export async function DELETE(): Promise<NextResponse<EnquiryApiResponse>> {
  return GET();
}

export async function PATCH(): Promise<NextResponse<EnquiryApiResponse>> {
  return GET();
}
