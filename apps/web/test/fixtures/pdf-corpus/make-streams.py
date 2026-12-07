"""Makes the PDF viewer corpus's image streams (committed beside this file).

    python apps/web/test/fixtures/pdf-corpus/make-streams.py

Needs Pillow built with OpenJPEG, libtiff and LittleCMS (the PyPI wheels are). The
corpus test (src/lib/pdf-viewer-corpus.test.ts) wraps these streams into PDFs itself, so
no PDF is committed. Every picture is made up: flat colours and a square.
"""
import io
import pathlib

from PIL import Image, ImageCms, ImageDraw
from PIL.TiffImagePlugin import ImageFileDirectory_v2  # noqa: F401  (tags come from tag_v2)

HERE = pathlib.Path(__file__).resolve().parent


def red_blue() -> Image.Image:
    """64 x 48: left half red, right half blue."""
    image = Image.new('RGB', (64, 48), (0, 0, 255))
    ImageDraw.Draw(image).rectangle([0, 0, 31, 47], fill=(255, 0, 0))
    return image


def square() -> Image.Image:
    """64 x 64, 1 bit: a square from 16 to 47 that a PDF shows black on white.

    Pillow writes a Group 4 TIFF as MinIsBlack, so its 0 bits are what Group 4 codes as white
    runs, and a PDF CCITTFaxDecode (BlackIs1 false) shows those as white: the background is 0
    here and the square 1.
    """
    image = Image.new('1', (64, 64), 0)
    ImageDraw.Draw(image).rectangle([16, 16, 47, 47], fill=1)
    return image


def g4_strip(image: Image.Image) -> bytes:
    """The CCITT Group 4 data of a one-strip TIFF (K < 0 in PDF terms)."""
    out = io.BytesIO()
    image.save(out, format='TIFF', compression='group4', rowsperstrip=image.height)
    out.seek(0)
    tiff = Image.open(out)
    offsets, counts = tiff.tag_v2[273], tiff.tag_v2[279]
    assert len(offsets) == 1 and len(counts) == 1, 'one strip'
    data = out.getvalue()
    return data[offsets[0]:offsets[0] + counts[0]]


def main() -> None:
    picture = red_blue()
    jpeg = io.BytesIO()
    picture.save(jpeg, format='JPEG', quality=95, subsampling=0)
    (HERE / 'red-blue.jpg').write_bytes(jpeg.getvalue())
    j2k = io.BytesIO()
    picture.save(j2k, format='JPEG2000', no_jp2=True, irreversible=False)
    (HERE / 'red-blue.j2k').write_bytes(j2k.getvalue())
    (HERE / 'square.g4').write_bytes(g4_strip(square()))
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB'))
    (HERE / 'srgb.icc').write_bytes(profile.tobytes())


if __name__ == '__main__':
    main()
