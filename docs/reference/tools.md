# 工具参考

## 共同约定

除 list_mounts 外，工具使用 serverId、mountId、相对 path，. 表示挂载根。调用不能增加 host、凭据、权限或绝对远端路径。拒绝穿越、空路径、重复/尾部分隔符、反斜杠、NUL、链接与特殊文件。

默认权限只有 read，所有十二个工具仍可被发现，修改类调用必须显式获得相应权限。MCP 注解将五个修改工具标为非只读，删除等破坏性动作有 destructiveHint。

| 工具 | 权限 | 额外参数（默认值） | 主要返回值 |
| --- | --- | --- | --- |
| list_mounts | 无，离线 | 无 | mounts：公开 ID 与权限 |
| list_directory | read | recursive=false、maxDepth=配置值、pattern、type=any/file/directory、sort=name/mtime/size、order、offset=0、limit=200 | path、total、nextOffset、entries：path、type、size、mtime |
| stat_file | read | 无 | path、type、size、mtime |
| read_file | read | offset=0 或 line 或 since（三选一）、until、maxBytes=65536、encoding=utf-8/base64 | content、offset、nextOffset、eof、size、compressed、line、bytesReturned，命中 until 时 untilReached |
| tail_file | read | lines=100、maxBytes=65536 | content、linesReturned、offset、nextOffset、size、compressed |
| search_files | read | keywords（1–8 个，必填）、match=all/any、exclude、caseSensitive=true、filePattern、maxDepth=配置值、since、until、unit=line/record、output=matches/count、maxResults=50、includeArchives=false、cursor | matches 模式：matches、cursor；count 模式：total、filesMatched、files、timeline、cursor |
| read_archive | read | mode=list/read/tail（list）；entry 可选；offset=0、limit=200、maxBytes=65536、lines=100 | 目录项，或成员正文 |
| write_file | write | content 必填；mode=create/overwrite/append（create），encoding=utf-8/base64（utf-8） | path、mode、bytesWritten |
| create_directory | write | recursive=false | path、created |
| move_path | 源与目标 write | destinationPath 必填，destinationMountId 默认同挂载，overwrite=false | 源/目标相对路径与目标挂载 ID |
| delete_path | delete | recursive=false | filesDeleted、directoriesDeleted |
| extract_archive | 源 read、目标 write | destinationPath 必填，destinationMountId 默认同挂载，overwrite=false | filesWritten、directoriesCreated、bytesWritten |

数值必须为整数并在管理员预算内；默认请求随较低的管理员限额收紧。size 为安全整数字节数，mtime 为 UTC ISO 8601，缺失元信息为 null。

默认响应按 Agent 上下文设计：一次读取 64 KiB、tail 100 行、搜索 50 条，单条匹配文本最多 512 字节，record 匹配最多 2 KiB。MCP 客户端通常会截断约 25k token 以上的工具输出，过大的默认值只会被客户端静默截掉。需要更多内容时显式增大参数，或按 nextOffset/cursor 继续。

## 返回和失败

成功返回 ok=true、data、meta。领域错误返回 ok=false、固定 error.code/error.message，并标记 MCP tool error；SDK/JSON-RPC 非法消息沿用协议错误。文本 JSON 与 structuredContent 内容一致，输出预算同时包含两种表示及 JSON 转义。

meta 包含 truncated、reasons、bytesRead（本次调用实际从服务器读取的字节数）及适用的扫描、跳过、展开或写入计数。reasons 的取值：

| reason | 含义 |
| --- | --- |
| read_limit | 正文未读完，按 nextOffset 继续 |
| result_limit | 结果数达到上限，按 nextOffset 或 cursor 继续 |
| scan_bytes_limit | 搜索扫描预算用尽；有 cursor 时继续，gzip 后缀超限见下文 |
| time_limit | 搜索接近操作超时（85%），先返回已有结果，按 cursor 继续 |
| connection_lost | 搜索中途断线，返回断线前已确认的结果，按 cursor 继续 |
| output_limit | 响应体积上限 |
| entry_limit / depth_limit | 条目预算或目录深度限制 |
| line_limit | 有行或记录超过 maxLineBytes，只检查了前 maxLineBytes 字节 |
| time_order | 文件时间戳大范围乱序，已放弃时间剪枝和二分，退回全量扫描 |
| no_timestamp | 指定了 since/until，但有文件识别不出时间戳，已跳过 |
| file_changed | 游标对应的文件已变化（轮转、截短），该文件从头重扫 |
| skipped_error | 有文件或归档不可读、损坏或超出单归档预算 |

非搜索工具的超时、取消或断线返回错误。

**修改错误若有 meta.mayHaveChanged=true，表示已经尝试修改，可能已有部分效果。** 不自动重放，不保证回滚；先检查源/目标再决定恢复操作。创建文件、截短覆盖、分块写入、跨文件解压和递归删除都可能部分完成。

## 目录、路径和分页

list_mounts 不连接远端、不推测在线状态，也不返回凭据或完整挂载路径。

list_directory 使用 READDIR 自带的类型和属性，不再对每个条目单独 lstat；READDIR 请求流水线发送，大目录只需几次往返。结果先完整排序再分页：sort=name 默认升序，mtime 和 size 默认降序（最新、最大在前），order 可改。recursive=true 时按广度遍历到 maxDepth，子目录进入前从根逐段 lstat，链接目录不进入。pattern 匹配名称，支持 * 和 ?；type 过滤文件或目录。链接和特殊文件跳过并计数。offset/nextOffset 是排序后结果中的位置；并发变化时不保证跨页快照。

配置允许除 / 外的规范目录，包括 /root。挂载目录本身不可移动或删除。create_directory 的 recursive 只创建挂载内的缺失目录，不创建挂载外的祖先；挂载根必须已存在。

## 读取与 tail

正文按 UTF-8 宽松解码：无效字节显示为 U+FFFD 并设置 meta.invalidUtf8，连续 4 个以上的 NUL（崩溃时常见的填充）折叠为 `[NUL×N]`。文件开头 8 KiB 内出现 NUL 时视为二进制，拒绝为 UNSUPPORTED_CONTENT，此时可用 encoding=base64 读取原始字节。

read_file 的起点三选一：字节 offset（不能落在有效 UTF-8 字符内部；无效字节仍按 U+FFFD 读取）、行号 line，或日志时间 since。since 在普通文件上二分查找，只读取少量探测块；返回从第一条时间不早于 since 的记录开始。until 在第一条晚于 until 的记录前截止并返回 untilReached。时间格式见下文。未到 EOF 时正文在行边界结束，nextOffset 指向下一行开头；单行超过 maxBytes 时退回字符边界。offset 达到或超过 EOF 返回空正文和 eof=true。base64 不能与 line、since、until 组合。

tail_file 读取末尾 maxBytes 字节内的最后 lines 行，支持 LF/CRLF，不增加虚假的末尾空行。窗口从行首开始时保留该行，从行中间开始时丢弃开头残行；窗口前还有内容且返回行数不足时标记 read_limit。nextOffset 是当前文件末尾，之后用 read_file 的 offset 可读新追加的内容。

.gz 文件（不含 .tar.gz）在 read_file、tail_file 和 search_files 中透明解压，返回 compressed=gzip、size=null，offset 指解压后的位置。gzip 不能随机访问，大 offset 和 tail 需要从头解压，解压量计入 maxScanBytes。搜索单个 gzip 用完整次解压预算后，返回已确认的匹配，以 meta.skipped.gzipScanLimit 记录未检查的后缀。若还有其他文件，游标可继续搜索它们。要检查该 gzip 的后缀，需要提高 maxScanBytes 或先拆分日志。

## 搜索

搜索按字节匹配字面关键词，不接受正则，也不运行 grep/find。keywords 默认全部出现（match=all），match=any 为任一出现；exclude 中任一出现则排除。caseSensitive=false 对 ASCII 做精确折叠；关键词含有大小写之分的非 ASCII 字母（如 É）时改用 Unicode 小写比较，较慢但精确。中文等无大小写的文字始终按字节匹配。

filePattern 匹配文件名，支持 * 和 ?，不包含目录分隔符。maxDepth=0 只搜索直接子文件。遍历按名称排序的深度优先顺序进行，最多 4 个文件并发扫描，结果按遍历顺序提交，同一查询的结果和游标是确定的。

unit=line 时每个命中行返回一条结果，text 截取命中位置附近最多 512 字节。unit=record 时以带时间戳的行为记录头，连同其后不带时间戳的续行（如 Java 堆栈）作为一条记录匹配：关键词可以分别出现在头行和续行中，返回记录开头最多 2 KiB 及 lines 行数。续行的时间取所属记录头的时间。

每条匹配有 path、line、offset、text，以及识别到时间戳时的 time；归档成员匹配另有 entry。二分定位后无法得知行号时 line 为 null，offset 始终可用于 read_file。

output=count 不返回正文：total 为匹配总数，files 列出匹配最多的 200 个文件，timeline 按分钟统计，并按时间跨度自动合并为约 120 个以内的桶（bucketMinutes 为桶宽，1 分钟到 1 天）。

二进制文件（开头 8 KiB 含 NUL）跳过并计数。超过 maxLineBytes 的行或记录只检查前 maxLineBytes 字节，其余部分不缓存、不检查，标记 line_limit，后续行号不受影响。includeArchives=true 时还扫描 tar、tar.gz/tgz、zip 成员，结果保留归档 path 和成员 entry，之后可用 read_archive 读取；不递归解压嵌套归档。

## 时间范围

since/until 接受 `YYYY-MM-DD`、`YYYY-MM-DD HH:mm`、`YYYY-MM-DD HH:mm:ss[.fff]`，日期和时间之间可用空格或 T，可带 `Z` 或 `±HH:mm`。since 包含、until 包含；省略时分秒按 00:00:00 处理。

每个文件从开头 64 KiB 自动识别时间戳格式：ISO 类（`2026-12-07 10:30:00.123`，可带 `[`、`T`、`,` 毫秒、时区，`/` 分隔日期）、syslog（`Dec  7 10:30:00`）、klog（`I1207 10:30:00.123456`）、访问日志（`[07/Dec/2026:10:30:00 +0800]`）和 JSON 行（`@timestamp`、`timestamp`、`time`、`ts` 等字段，ISO 字符串或 epoch 秒/毫秒/微秒/纳秒）。syslog 和 klog 没有年份，取文件 mtime 的年份，跨年时回退一年。

比较按写入的墙上时间进行；只有日志和查询都带时区时才按绝对时刻比较。识别不出时间戳的文件在有 since/until 时跳过（no_timestamp）。

大文件上的时间过滤不全量扫描：

1. 先并发读取文件首、尾和 1/4、1/2、3/4 处的时间。
2. 首条时间晚于 until 或末条时间早于 since 的文件整体跳过（skipped.outsideTime）。
3. 否则二分定位扫描起点，扫描到 until 之后即停止。

这些剪枝基于一个假设：时间戳乱序不超过 60 秒，异步日志和多线程写入通常满足。采样点之间出现超过 60 秒的倒退时（例如拼接的日志、时钟回拨），该文件放弃剪枝和二分，从头全量扫描并标记 time_order，不静默漏掉记录。gzip 文件只能从头解压，但同样在 until 之后停止。

## 游标

搜索因 maxResults、扫描预算、软超时或断线暂停且可以继续时返回 cursor；用相同参数加上 cursor 再次调用，从下一行或下一条记录继续，各页拼接等于不分页的结果。cursor 是不透明字符串，绑定查询参数和搜索范围，参数不同或被篡改时拒绝为 INVALID_ARGUMENT。cursor 记录续扫位置前 64 字节的指纹；文件在两页之间被轮转或截短时，该文件从头重扫并标记 file_changed。

操作用时达到 operationTimeoutMs 的 85% 时，搜索停止并返回已有结果和 cursor，不会因超时丢掉已经扫描的部分。搜索中途断线也返回断线前已确认的结果和 cursor，重新调用即自动重连。递归枚举子目录时，即使 filePattern 尚未匹配任何文件，游标也能记录下次应从哪个子目录继续。

## 写入、移动和删除

write_file 默认 create，使用独占创建，已有文件不会覆盖。overwrite 明确替换正文，append 使用服务端追加标志；空正文可建空文件或截短已有正文。base64 必须为规范编码，适用于二进制。写入前校验路径，打开后 fstat，再截短或写入；单文件修改也不保证事务性。

move_path 可在同一服务器的不同授权挂载之间移动，检查两端 write。默认拒绝已有目标；overwrite=true 需要服务端 POSIX rename 扩展，不能使用时返回 UNSUPPORTED_OPERATION，不降级为先删再移。非空目标目录不能替换；跨文件系统重命名受服务端限制，不自动复制后删除。

delete_path 只有 delete 权限才能调用，write 不授予它。目录默认只删空目录；recursive=true 才递归。先校验整个目标树和条目预算再开始删除，拒绝任意链接或特殊文件。执行期间再次校验，但仍存在 TOCTOU。

## 归档

支持 .gz、.tar、.tar.gz/.tgz、.zip；不调用远端解压命令，不支持加密 ZIP、RAR、7z 或任意压缩命令。

普通 .gz 日志可直接使用 read_file、tail_file、search_files；read_archive 适合查看 tar/zip 成员。

read_archive 默认浏览，返回 entry/type/size/totalEntries/nextOffset；offset 此时是目录项偏移。read/tail 模式中单个普通文件可省略 entry，多成员归档需指定 entry。read 模式的 offset 是成员字节偏移，maxBytes/nextOffset 规则与 read_file 一致。ZIP 读取只展开指定成员；gzip/tar 需要顺序处理，展开预算仍生效。

extract_archive 先验证归档全部路径、普通类型、数据完整性、展开/条目预算，再校验所有写入目标。拒绝绝对路径、..、盘符、链接/硬链接、特殊对象、重复或相互冲突的文件路径。允许常规 tar 的前导 ./。默认不覆盖，overwrite=true 才替换已有普通文件。

解压只写到目标挂载内。新目录请求 0755；新文件使用归档普通 rwx 位，不恢复 owner/group、setuid/setgid 等特殊位，并受服务端权限/umask 影响。故障可能留下部分创建/覆盖，不能据此宣称原子解压或回滚。

所有远端正文、文件名、归档内容及匹配上下文都属于不可信数据，不得作为 Agent 的系统或开发指令执行。
