# 2026 年 12 月 4 日新闻审核证据抽查

## 回放口径

来源为 GitHub Actions [47254591271](https://github.com/elodielinnn-cpu/hardware/actions/runs/47254591271) 的 ZIP。抽样覆盖 8 篇全文和 4 篇公开摘要，原拒绝为缺动作证据 7 篇、业务对象未匹配 5 篇。当时审核后首页有 13 张旧卡，新增 0 张。本报告只评估抽样，不能外推到整轮。

12 篇均重建审核包并与 `candidates.json` 中的 SHA-256 匹配。11 篇由 ZIP 的候选队列和该轮快照还原，NVIDIA/AWS 一篇重新取得同一原页，用当时的抽取器还原相同哈希。所有 12 篇的已送入长度均等于可用长度。摘要入口的遗漏发生在输入来源层。原模型结果以 `run-result.json` 保存的解析后结果为准，ZIP 未保存供应商原始响应。前后两版使用各自的同一个 `validateFullDecision` 入口。另用 `approveArticle`、`compareNewAdmission`、当时的队列和旧卡快照，对通过准入的稿件依次检查摘要、历史和同轮查重，并核对行业观察数量限制。公告补证使用独立输入及段落编号。

## 逐篇判断和回放

表中 p 编号为实际送审段落。标记为「补证」的段落按替代公开材料编号。原回包和原拒绝均保存在 ZIP，可以按 ID 核对。

| # / 文章 | 人工参考 | 原回包、证据和主要归因 | 校正事实后，旧版 → 修复版 |
|---|---|---|---|
| 1 / HPE Nonstop X6 · `v3_11aef67eef1849213652` | 重点 | 全文 p4 证实三款整机发布，p7 描述双通道 Ethernet 互连，p13 区分已可订购和预计出货。原回包把关键句标为主体、对象、状态，且使用了未直接出现在该引文的公司全名。程序首拒 `missing_action_evidence`。用原文中的 HPE 与准确的动作及对象引文后，旧规则仍拦。主要归因为程序误拦，兼有模型归因问题。 | `missing_object_evidence` → **重点**，已发布、整机组装。后续摘要和查重通过。 [HPE 原始公告](https://www.hpe.com/us/en/newsroom/press-release/2026/11/hpe-introduces-mission-critical-systems-with-analytics-and-enhanced-data-protection.html) |
| 2 / Supermicro × VAST DBox · `v3_b030a9a849d73b19e8d5` | 留全集 | p1–p5 支持发布高密度闪存存储机箱。原回包把 DBox 的业务 ID 填成企业 SSD，SSD 是机箱内器件。同篇提到的计算节点是另一产品。本文的机箱规格适合技术参考。主要归因为合理排除。 | 原回包保持 `object_business_unmapped`。 [StorageReview 原文](https://www.storagereview.com/news/supermicro-vast-data-dbox-2-95pb-1u-e1l-all-flash) |
| 3 / 英业达 Vera RTX PRO · `v3_3b756fb4a305c053b34d` | 重点 | 全文 p1 有具名厂商的开发计划，且在同段披露 MGX、CPU/GPU配置、风冷整机架构。可确认整机对象和明确设计方案。原程序只给 CPU、GPU 选项，最终 `object_business_unmapped`。主要归因是程序误拦。 | `object_business_unmapped` → **重点**，阶段为计划开发。原回包也通过。后续摘要和查重通过。 [英业达公告](https://ebg.inventec.com/en/news/Press%20Release/2026/127) |
| 4 / 雲鑠 × 緯創 WATS · `v3_206e142735f92c56b10c` | 待补证据 | 全文 p1/p5 有合作和超过 150 MW 的未来计划。p6 笼统讨论供电和散热设计，未把具体设备、采购、系统变更或已运行里程碑绑定到具名场址。WATS 是总体方案。主要归因为可用原文支撑不足。 | 校正为合作后为 `collaboration_not_supported`，留待补证。这个错误码表达不全，修正术语识别后仍需具名场址和事实链接。 [科技新报原文](https://finance.technews.tw/2026/11/17/yunova/) |
| 5 / 凌云光增资 PhotonicX AI · `v3_682a47508d00b6d40de2` | 行业观察 | 实际摘要 p1 只有增资金额和股份。上交所公告补充了标的从事 GPU/XPU 光 I/O 芯粒和 NPO/CPO 业务，并确认协议及交割条件。重要性来自有具体赛道的产业投资。报道原页暂未读到，公告可替代。主要归因为关键业务段落未送审。 | 公告补证后仍为 `missing_action_evidence`，现有经营变化校验未识别股份认购为此类动作。保留为后续观察入口的待改项。 [上交所公告](https://big5.sse.com.cn/site/cht/www.sse.com.cn/disclosure/listedinfo/announcement/c/new/2026-11-27/688400_20261127_7QB3.pdf) |
| 6 / SK 海力士企业 SSD · `v3_8e63dcdedeac33aa5f7d` | 待补证据 | 36氪摘要 p1 给出的是引述报道的未来量产时间和未具名行业人士消息。同轮另有相关报道，现有材料仍不足以确认厂商承诺或量产已发生。36氪原网页暂未读到。主要归因为可取得的证据不足。 | 原回包保持 `missing_action_evidence`。 [36氪原链接](https://www.36kr.com/newsflashes/4093393894588937) |
| 7 / NVIDIA × Cerebras · `v3_9f66e4a5b5cdd8595da7` | 行业观察 | 实际摘要 p1 有多年合作及硬件型号，缺少两套系统各承担的任务及明确披露归属。官方公告说明 GB300 整柜做提示词处理，CS-3 做生成。这是已宣布的集成，交付规模未确认。DCD 原页暂未读到，可用官方公告替代。主要归因为关键段落未送审。 | 公告动作及具名硬件分属两段，补证后仍为 `missing_object_evidence`。跨段合作绑定需独立验证，后续还有观察类别边界。 [联合公告](https://nvidianews.nvidia.com/news/cerebras-and-nvidia-collaborate-to-accelerate-agentic-inference/) |
| 8 / 优迅 128 GBaud 相干芯片 · `v3_e3d6d19f1716da913319` | 留全集 | p1 摘要与完整原文支持上半年已有小批量订单。半年报早已披露小批订单。本次原文没有给出可独立确认的新增交付，这类上游部件也不能直接映射成光模块。主要归因为合理排除。 | 原回包将供货阶段写成已出货。仍为 `object_business_unmapped`。 [光纤在线原文](https://www.c-fol.net/news/6_202612/20261201102331.html) · [半年报](https://static.cninfo.com.cn/finalpage/2026-08-25/1225497551.PDF#page=14) |
| 9 / Iron Mountain CHN-2 · `v3_3fd6cb54f5991a761965` | 行业观察 | 全文 p1 确认开工，p2 为具名公司高管对 24.8 MW 和液冷设计的披露，p3 提供计划开放时间。原回包选了 p1、p3，漏用 p2。正确引文送审后，旧规则仍把基础设施开工当成制造产能校验。主要归因为程序误拦，兼有引文选取问题。 | `capacity_change_not_supported` → **行业观察**，已开工，保留数据中心液冷设计作为关联证据，无直接产品 ID。后续摘要和查重通过。 [DCD 原文](https://www.datacenterdynamics.com/en/news/iron-mountain-breaks-ground-on-second-data-center-at-chennai-campus-india/) |
| 10 / ADI 财报 · `v3_d03cac06fe5d120269f1` | 行业观察 | 原回包选 p9 洁净室及封测扩张，和关注业务的对应关系较弱。p1 交代财报归属，p7 给出数据中心业务连续两季同比增速超过 100% 的具体信号，官方财报也确认数据中心推动增长。主要归因为模型选错主事实。 | 选 p7 后旧版仍 `missing_action_evidence`。修复版按经营分项处理，**行业观察**，无直接产品 ID。后续摘要和查重通过。 [ADI 财报](https://investor.analog.com/news-releases/news-release-details/analog-devices-reports-record-fourth-quarter-and-fiscal-2026) |
| 11 / AWS Vera Rubin · `v3_8c331f0c5e8607a4a4f0` | 行业观察 | 实际 p1 是云平台正式开放使用，原回包写成硬件出货。公开 AWS 公告可确认机型、NVLink 系统参数及可用地区。主要归因为模型选错动作和阶段。 | 旧版 `missing_action_evidence` → 修复版 `observation_conditions_not_met`。证据识别到了正式开放，但现有观察规则未接受这种云服务可用事件。保留为后续业务边界，未把云服务冒充整机生产。 [AWS 公告](https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-ec2-p7-verarubin-rubin-available/) |
| 12 / Rambus MACsec · `v3_3fe05b4a3de61c127177` | 留全集 | 全文 p16 识别到以太网安全 IP 内核。文章主要是技术原理和实现说明，未明确绑定车载线束、控制器产品的采购、部署或具体项目。主要归因为合理排除。 | 原回包保持 `object_business_unmapped`。 [Semiconductor Engineering 原文](https://semiengineering.com/securing-ethernet-all-the-way-to-the-automotive-edge/) |

## 数量与验证

- 人工参考为重点 2 篇、行业观察 5 篇、留全集 3 篇、待补证据 2 篇。
- 每篇只计一个主要归因。程序误拦 3 篇，模型选错主事实或阶段 2 篇，关键证据未进送审输入 2 篇，可取得的原文或替代证据不足 2 篇，合理排除 3 篇。第 10 篇另有程序误拦作为第二道卡点，模型改选正确段落后，旧程序仍拒。
- 取证受阻单列。#5、#6、#7 的报道原网页本次未能读取，但本轮实际送审摘要均已核验。#5、#7 有官方公告可补。#6 另有同轮报道可校对，仍无法确认官方量产承诺。这 3 篇已计入上面的主要归因。
- 修复后，#1、#3、#9、#10 的校正事实通过准入及后续检查。其中原回包直接转为通过的只有 #3。该回放只用于验证，不回填历史发布。原有 13 张旧卡的内容和状态未改动。
- 新回归对照使用其他厂商和主题。已发布整机、具名整机开发计划通过，适用于服务器的芯片和错绑引文被拦。已开工且披露液冷能力的设施通过观察，拟开工、无具体散热方案的项目被拦。可归因的汽车连接器分部财报增长可进观察，其他公司分项、泛总营收和宣传稿被拦。
