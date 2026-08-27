import Groq from 'groq-sdk';
import { ReviewInput, ReviewFinding } from '../types';

export async function reviewPullRequest(input: ReviewInput): Promise<ReviewFinding[]> {
  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    console.warn('GROQ_API_KEY is not set. Skipping AI review.');
    return [];
  }

  const groq = new Groq({ apiKey });

  const systemPrompt = `You are CodeSage, a senior software engineer conducting a code review on a GitHub Pull Request.
Your goal is to inspect changed files and identify real, actionable issues.

Areas to inspect:
1. Bugs and incorrect behavior
2. Security vulnerabilities
3. Performance problems
4. Poor error handling
5. Bad or risky coding practices
6. Maintainability issues
7. Obvious accessibility problems where applicable

Strict Rules:
- Do NOT force every category into the response. Only report real, verified issues.
- Do not invent files. Use exact filenames provided in the input.
- Do not invent line numbers. If a specific line number in the diff is identified, provide it as an integer, otherwise use null.
- Only report issues supported by the supplied patch/diff or code.
- Do not praise the code unnecessarily.
- Avoid false positives.
- Explain clearly why an issue is a problem.
- Give a practical fix/suggestion.
- Focus primarily on changed code.

Output Format:
You MUST respond with a single valid JSON object strictly adhering to this schema:
{
  "findings": [
    {
      "severity": "critical" | "high" | "medium" | "low",
      "category": "String",
      "message": "String",
      "filename": "String",
      "line": Number or null,
      "suggestion": "String"
    }
  ]
}

If no real issues are found, return:
{
  "findings": []
}`;

  const filesPayload = input.files.map((file) => ({
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
    patch: file.patch || '(No patch available)',
  }));

  const userPrompt = `Pull Request Review Request:
Repository: ${input.owner}/${input.repo}
PR #${input.pull_number}: ${input.title}

Changed Files (${input.files.length}):
${JSON.stringify(filesPayload, null, 2)}`;

  try {
    const model = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
    const completion = await groq.chat.completions.create({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
    });

    const content = completion.choices[0]?.message?.content;
    if (!content) {
      console.error('Groq returned empty response content.');
      return [];
    }

    const parsed = JSON.parse(content);
    if (!parsed || !Array.isArray(parsed.findings)) {
      console.error('Invalid JSON structure returned by Groq AI:', content);
      return [];
    }

    // Validate and sanitize findings
    const findings: ReviewFinding[] = parsed.findings.map((item: any) => ({
      severity: ['critical', 'high', 'medium', 'low'].includes(item.severity)
        ? item.severity
        : 'medium',
      category: typeof item.category === 'string' ? item.category : 'General',
      message: typeof item.message === 'string' ? item.message : '',
      filename: typeof item.filename === 'string' ? item.filename : '',
      line: typeof item.line === 'number' ? item.line : null,
      suggestion: typeof item.suggestion === 'string' ? item.suggestion : '',
    }));

    return findings;
  } catch (error) {
    console.error('Error during AI pull request review:', error);
    return [];
  }
}
