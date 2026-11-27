---
"@chipmate/chipmate-indexing": patch
"chipmate": patch
---

修复 Windows 项目内向量库写入触发重复建索引的问题。文件通知丢失路径时核对源码，仅重新索引实际变化的文件。
