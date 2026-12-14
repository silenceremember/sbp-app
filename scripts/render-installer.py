import os
from pathlib import Path
os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
from PySide6.QtGui import QGuiApplication, QImage, QPainter, QColor, QFont
from PySide6.QtCore import QRectF
from PySide6.QtSvg import QSvgRenderer

app = QGuiApplication([])
root = Path(__file__).resolve().parents[1]
output = root / 'src-tauri' / 'installer'
output.mkdir(exist_ok=True)
logo = QSvgRenderer(str(root / 'src-tauri' / 'brand.svg'))
for name, width, height in [('sidebar', 164, 314), ('header', 150, 57)]:
    canvas = QImage(width, height, QImage.Format_RGB888)
    canvas.fill(QColor('#161816'))
    painter = QPainter(canvas)
    painter.setRenderHint(QPainter.Antialiasing)
    if name == 'sidebar':
        logo.render(painter, QRectF(17, 22, 62, 62))
        painter.setPen(QColor('#f1f3ed'))
        painter.setFont(QFont('Segoe UI', 18, QFont.DemiBold))
        painter.drawText(23, 119, 'SBP App')
        painter.setFont(QFont('Segoe UI', 9))
        painter.setPen(QColor('#acb4a7'))
        painter.drawText(23, 145, 'Ваши подключения.')
        painter.drawText(23, 162, 'Один клиент.')
        painter.setPen(QColor('#3b423b'))
        painter.drawLine(23, 264, 141, 264)
        painter.setPen(QColor('#f3a34b'))
        painter.setFont(QFont('Segoe UI', 9, QFont.DemiBold))
        painter.drawText(23, 287, 'WINDOWS')
    else:
        logo.render(painter, QRectF(8, 11, 35, 35))
        painter.setPen(QColor('#f1f3ed'))
        painter.setFont(QFont('Segoe UI', 13, QFont.DemiBold))
        painter.drawText(51, 35, 'SBP App')
    painter.end()
    assert canvas.save(str(output / (name + '.bmp')), 'BMP')
