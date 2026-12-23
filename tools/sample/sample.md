# mdit sample

Some *italic*, **bold**, ~~struck~~ and `inline code` with a [link](https://example.com).

## Lists

- bullet one
- bullet two
  - nested item
- [ ] todo
- [x] done

1. first
2. second

> A quoted line
> across two lines

---

## Table

| Name | Qty | Note |
|:-----|----:|:----:|
| Apple | 3 | **red** |
| Pear | 12 | `green` |

## Code

```js
const x = 42; // comment
function hi(name) { return `hello ${name}`; }
```

## Image

![local pic](pic.png)

## Mermaid

```mermaid
flowchart LR
  A[Start] --> B{Choice}
  B -->|yes| C[Do it]
  B -->|no| D[Skip]
```

```mermaid
sequenceDiagram
  Alice->>Bob: Hello
  Bob-->>Alice: Hi
```

Final paragraph.
