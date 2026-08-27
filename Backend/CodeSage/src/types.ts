export interface ReviewFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface ReviewInput {
  owner: string;
  repo: string;
  pull_number: number;
  title: string;
  files: ReviewFile[];
}

export interface ReviewFinding {
  severity: 'critical' | 'high' | 'medium' | 'low';
  category: string;
  message: string;
  filename: string;
  line: number | null;
  suggestion: string;
}
