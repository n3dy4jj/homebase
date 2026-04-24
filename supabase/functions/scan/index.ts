import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_API_KEY')!
const RATE_LIMIT_PER_HOUR = 5

const SCAN_PROMPT = `You are an AI home inspection system. Analyze this room image and identify every visible home system, appliance, fixture, or structural element a homeowner should maintain.

Return ONLY valid JSON, no markdown:
{
  "roomType": "string",
  "items": [{
    "name": "string",
    "category": "HVAC | Plumbing | Electrical | Appliance | Structural | Safety",
    "brand": "string or null",
    "estimatedAge": "string",
    "condition": "Good | Fair | Poor | Unknown",
    "riskLevel": "LOW | MEDIUM | HIGH",
    "riskReason": "string",
    "fixCost": number,
    "ignoreCost": number,
    "urgency": "Routine | Soon | Urgent | Critical",
    "recommendation": "string",
    "box": { "x": 0-100, "y": 0-100, "w": 10-50, "h": 10-40 }
  }],
  "totalAtRisk": number,
  "healthScore": 0-100,
  "summary": "string"
}`

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } }
    )

    const { data: { user } } = await supabase.auth.getUser()
    const userId = user?.id ?? req.headers.get('x-forwarded-for') ?? 'anon'

    // Server-side rate limit
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString()
    const { count } = await supabase
      .from('scan_events')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .gte('created_at', hourAgo)

    if ((count ?? 0) >= RATE_LIMIT_PER_HOUR) {
      return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
        status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const { imageBase64 } = await req.json()
    if (!imageBase64 || typeof imageBase64 !== 'string' || imageBase64.length > 2_000_000) {
      return new Response('Invalid payload', { status: 400, headers: corsHeaders })
    }

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1000,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } },
          { type: 'text', text: SCAN_PROMPT }
        ]}]
      })
    })

    await supabase.from('scan_events').insert({ user_id: userId })

    const result = await anthropicRes.json()
    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
})