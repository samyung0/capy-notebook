# Builds the film deck: lecture.pptx with a small picture on slide 1 whose
# click link names a film (uv run --with python-pptx python -I build_deck.py
# <lecture.pptx> <out.pptx> <film URL> <picture.png>).
import sys
from pptx import Presentation
from pptx.util import Inches
from pptx.enum.shapes import MSO_SHAPE_TYPE
src, out, url, still = sys.argv[1:5]
prs = Presentation(src)
slide = prs.slides[0]
pics = [s for s in slide.shapes if s.shape_type == MSO_SHAPE_TYPE.PICTURE]
print('slide 1 shapes', [(s.shape_type, s.name) for s in slide.shapes])
if pics:
    pic = pics[0]
else:
    pic = slide.shapes.add_picture(still, Inches(0.5), Inches(0.5), width=Inches(3))
pic.click_action.hyperlink.address = url
prs.save(out)
print('linked', pic.name, '->', url)
