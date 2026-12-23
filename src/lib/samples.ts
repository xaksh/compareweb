export interface Sample {
  id: string
  label: string
  leftName: string
  rightName: string
  left: string
  right: string
}

export const SAMPLES: Sample[] = [
  {
    id: 'typescript',
    label: 'TypeScript refactor',
    leftName: 'cart.ts',
    rightName: 'cart.ts',
    left: `export interface CartItem {
  sku: string
  price: number
  qty: number
}

export function total(items: CartItem[]): number {
  let sum = 0
  for (const item of items) {
    sum += item.price * item.qty
  }
  return sum
}

export function isEmpty(items: CartItem[]): boolean {
  return items.length === 0
}
`,
    right: `export interface CartItem {
  sku: string
  price: number
  qty: number
  tags?: string[]
}

export function total(items: CartItem[]): number {
  return items.reduce((sum, item) => sum + item.price * item.qty, 0)
}

export function isEmpty(items: CartItem[]): boolean {
  return items.length === 0
}

export function applyDiscount(items: CartItem[], pct: number): number {
  return total(items) * (1 - pct / 100)
}
`,
  },
  {
    id: 'json',
    label: 'JSON config change',
    leftName: 'config.json',
    rightName: 'config.json',
    left: `{
  "name": "compareweb",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "dev": "vite",
    "build": "vite build"
  },
  "features": {
    "darkMode": true,
    "telemetry": true
  }
}
`,
    right: `{
  "name": "compareweb",
  "version": "2.0.0",
  "private": true,
  "scripts": {
    "dev": "vite --host",
    "build": "tsc -b && vite build",
    "preview": "vite preview"
  },
  "features": {
    "darkMode": true,
    "telemetry": false,
    "folderCompare": true
  }
}
`,
  },
  {
    id: 'python',
    label: 'Python cleanup',
    leftName: 'utils.py',
    rightName: 'utils.py',
    left: `def greet(name):
    return "Hello, " + name + "!"

def add(a, b):
    result = a + b
    return result

# TODO: handle None values
def slugify(text):
    return text.lower().replace(" ", "-")
`,
    right: `def greet(name: str) -> str:
    return f"Hello, {name}!"


def add(a: int, b: int) -> int:
    return a + b


def slugify(text: str) -> str:
    return "-".join(text.lower().split())
`,
  },
]
