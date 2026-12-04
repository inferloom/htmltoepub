#!/usr/bin/env python3
"""Write the TXT-to-EPUB test fixtures (original text) in several encodings.

Usage: python3 tests/make-txt-fixtures.py   (writes tests/fixtures/txt/)
"""
from pathlib import Path

OUT = Path(__file__).resolve().parent / "fixtures" / "txt"

ZH_HANS = """《星河旅人》
作者：林远
内容简介：一个关于远行与归来的小故事。

目录
第一章 出发
第二章 海上的灯塔
第三章 归途

第一章 出发
　　清晨的码头还没有完全醒来，海风带着潮湿的盐味，从船坞那边一阵一阵地吹过来。
　　阿远把背包放在脚边，抬头看了看灰白色的天空。“今天会是个好天气吗？”他问身边的老船长。
　　老船长笑了笑，没有回答，只是把手里的缆绳又紧了紧。
第一章的故事其实发生在很多年以前，那时候码头上还没有电灯，人们只能依靠灯塔的光来辨认方向，也依靠彼此的呼喊声来确认自己还没有迷路。
第二章 海上的灯塔
　　船离岸以后，海面变得开阔起来。远处有一座白色的灯塔，像一根插在海里的蜡烛。
　　“那是我们今晚要停靠的地方。”老船长说，“灯塔里住着一位很少说话的守望者。”
　　阿远在本子上画下了灯塔的样子：圆圆的塔身、小小的窗户，还有顶上那一圈明亮的光。
第三章　归途
　　三天以后，他们沿着原路返回。阿远发现，回去的路似乎比来时短了许多。
　　他把那本画满了灯塔、海鸟和星星的本子送给了老船长。老船长看了很久，说：“下次，你来掌舵。”
番外 灯塔守望者
　　守望者每天晚上都会在灯下写一页日记，记下经过的每一条船。
"""

ZH_HANT = """《星河旅人》
作者：林遠

第一章 出發
　　清晨的碼頭還沒有完全醒來，海風帶著潮濕的鹽味，從船塢那邊一陣一陣地吹過來。
　　阿遠把背包放在腳邊，抬頭看了看灰白色的天空。「今天會是個好天氣嗎？」他問身邊的老船長。
第二章 海上的燈塔
　　船離岸以後，海面變得開闊起來。遠處有一座白色的燈塔，像一根插在海裡的蠟燭。
　　「那是我們今晚要停靠的地方。」老船長說，「燈塔裡住著一位很少說話的守望者。」
第三章 歸途
　　三天以後，他們沿著原路返回。阿遠發現，回去的路似乎比來時短了許多。
"""

JA = """星の旅人

第一章　旅立ち
　朝の港はまだ静かで、潮の香りが風に乗って流れてきた。
　少年はかばんを足もとに置き、白い空を見上げた。「今日は晴れるでしょうか」と船長にたずねた。
第二章　灯台
　船が岸を離れると、海は広く明るくなった。遠くに白い灯台が見えた。
"""

EN_WRAPPED = """THE LIGHTHOUSE KEEPER'S NOTEBOOK

by A. Example

CONTENTS

CHAPTER I. The Arrival
CHAPTER II. The Long Night


CHAPTER I.
The Arrival

The boat came in a little after noon, low in the water and smelling
of tar and old rope. Nobody on the pier seemed surprised to see it,
which surprised me more than anything else that day.

I had read about the island in a small grey manual, and as described in
Chapter 2 of the old manual, the lamp must be lit before the first star
can be seen. I meant to keep that rule.

CHAPTER II.
The Long Night

The wind rose after supper. By ten o'clock the whole tower hummed like
a struck bell, and I sat by the lamp writing everything down, because
writing was the only thing that kept my hands from shaking.

The morning came grey and quiet. The boat was gone, the lamp was still
burning, and the notebook was full.
"""

FR = """Le carnet du gardien

Chapitre premier

L'élève arriva à la première heure, sans bagage, avec un carnet sous le bras.
Il était à peine âgé de seize ans, mais il connaissait déjà la côte mieux que personne.
Où allait-il ? Personne ne le savait. Il répondit seulement : « Là où la lumière s'arrête. »
"""

KO = """등대지기의 일기

제1장 도착
작은 배가 정오가 조금 지나서 항구에 들어왔다. 부두에 있던 사람들은 아무도 놀라지 않았다.
제2장 긴 밤
저녁을 먹은 뒤 바람이 거세졌다. 나는 등불 옆에 앉아 모든 것을 적었다.
"""

RU = """Записки смотрителя маяка

Глава 1
Старый маяк стоял на самом краю острова, и каждый вечер смотритель поднимался по винтовой лестнице, чтобы зажечь огонь.
Ветер с моря был холодным, но он привык к нему за долгие годы службы. Внизу шумели волны.
Глава 2
Утром лодка ушла, а лампа всё ещё горела. Он записал в тетрадь всё, что видел за ночь, и лёг спать.
Над морем медленно поднималось солнце, и чайки кричали над скалами.
"""

EN_SMART = "The keeper said “goodnight” — and the lamp went on.\nIt’s a long night.\n"


def write(name, text, encoding, newline="\n", bom=b""):
    data = bom + text.replace("\n", newline).encode(encoding)
    (OUT / name).write_bytes(data)
    print(f"  {name}: {len(data)} bytes ({encoding})")


OUT.mkdir(parents=True, exist_ok=True)
write("zh-hans-utf8.txt", ZH_HANS, "utf-8")
write("zh-hans-gbk-crlf.txt", ZH_HANS, "gbk", newline="\r\n")
write("zh-hant-big5.txt", ZH_HANT, "big5")
write("ja-shift-jis.txt", JA, "shift_jis")
write("zh-hans-utf16le-bom.txt", ZH_HANS, "utf-16-le", bom=b"\xff\xfe")
write("zh-hans-utf8-bom.txt", ZH_HANS, "utf-8", bom=b"\xef\xbb\xbf")
write("en-wrapped.txt", EN_WRAPPED, "ascii")
write("fr-latin1.txt", FR, "latin-1")
write("en-cp1252-quotes.txt", EN_SMART, "cp1252")
write("ko-euc-kr.txt", KO, "euc_kr")
write("zh-hant-gbk.txt", ZH_HANT, "gbk")
write("ja-euc-jp.txt", JA, "euc_jp")
write("ru-cp1251.txt", RU, "cp1251")
