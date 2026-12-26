import UIKit

/// The words of the native screens.
enum Text {
    static let welcome = "Welcome to Deft"
    static let addressLabel = "Workspace address"
    static let addressHint = "name.deft.ing"
    static let addressHelp = "The address you use for Deft in a browser. Ask your workspace admin if you do not know it."
    static let continueLabel = "Continue"
    static let checking = "Checking…"
    static let changeAddress = "Change address"
    static let tryAgain = "Try again"
    static let offlineTitle = "Deft can’t be reached"
    static let offlineText = "Check your connection, then try again."
    static let downloadFailed = "The file could not be downloaded. Try again."

    static func problem(_ error: AddressError) -> String {
        switch error {
        case .empty: return "Type your workspace address."
        case .notHttps: return "The address must start with https://."
        case .invalid: return "That is not a web address. It looks like name.deft.ing."
        }
    }

    static func problem(_ answer: ServerAnswer, at origin: Origin) -> String? {
        switch answer {
        case .deft: return nil
        case .other: return "There is no Deft server at \(origin.label). Check the address."
        case .unreachable: return "\(origin.label) does not answer. Check the address and your connection."
        case .insecure: return "\(origin.label) has no secure connection, so Deft did not open it."
        case .moved(let to): return "\(origin.label) leads to \(to.label). If that is your workspace, type that address."
        }
    }
}

/// The web app's own colours (apps/web globals.css), so the native screens and the page look like one app.
enum Colour {
    static let surface = pair(0xFBFAF7, 0x0F0E0D)
    static let field = pair(0xFFFFFF, 0x1A1916)
    static let text = pair(0x24221F, 0xEEEAE3)
    static let quiet = pair(0x57524A, 0xB4AEA4)
    static let line = pair(0xD2CABC, 0x3E3A34)
    static let error = pair(0xB3261E, 0xF2B8B5)
    static let link = pair(0x5B4ED1, 0xB3A9FF)
    static let accent = pair(0x5B4ED1, 0x5B4ED1)

    private static func pair(_ light: Int, _ dark: Int) -> UIColor {
        UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
        }
    }
}

enum Make {
    static func label(_ text: String, _ style: UIFont.TextStyle, _ colour: UIColor = Colour.text, bold: Bool = false) -> UILabel {
        let label = UILabel()
        label.text = text
        let font = UIFont.preferredFont(forTextStyle: style)
        label.font = bold ? UIFont(descriptor: font.fontDescriptor.withSymbolicTraits(.traitBold) ?? font.fontDescriptor, size: 0) : font
        label.adjustsFontForContentSizeCategory = true
        label.textColor = colour
        label.numberOfLines = 0
        return label
    }

    static func button(_ title: String, primary: Bool, _ action: @escaping () -> Void) -> UIButton {
        var look = primary ? UIButton.Configuration.filled() : .plain()
        look.title = title
        look.cornerStyle = .capsule
        if primary { look.baseBackgroundColor = Colour.accent; look.baseForegroundColor = .white }
        look.contentInsets = NSDirectionalEdgeInsets(top: 14, leading: 24, bottom: 14, trailing: 24)
        return UIButton(configuration: look, primaryAction: UIAction { _ in action() })
    }

    /// `content` in the middle of a scroll view. When there is no room for all of it, it scrolls.
    static func scroll(_ content: UIView) -> UIScrollView {
        let scroll = UIScrollView()
        for part in [scroll, content] { part.translatesAutoresizingMaskIntoConstraints = false }
        scroll.addSubview(content)
        let inside = scroll.contentLayoutGuide, frame = scroll.frameLayoutGuide
        let noTaller = inside.heightAnchor.constraint(equalTo: frame.heightAnchor)
        noTaller.priority = .fittingSizeLevel
        let width = content.widthAnchor.constraint(equalTo: frame.widthAnchor, constant: -48)
        width.priority = .required - 1 // Above the text's own width, so that large text is wrapped and not cut off.
        NSLayoutConstraint.activate([
            inside.widthAnchor.constraint(equalTo: frame.widthAnchor),
            inside.heightAnchor.constraint(greaterThanOrEqualTo: frame.heightAnchor),
            content.centerXAnchor.constraint(equalTo: inside.centerXAnchor),
            content.centerYAnchor.constraint(equalTo: inside.centerYAnchor),
            content.topAnchor.constraint(greaterThanOrEqualTo: inside.topAnchor, constant: 24),
            content.widthAnchor.constraint(lessThanOrEqualToConstant: 440),
            noTaller, width,
        ])
        return scroll
    }

    static func logo() -> UIImageView {
        let view = UIImageView(image: UIImage(named: "Logo"))
        view.contentMode = .scaleAspectFit
        view.heightAnchor.constraint(equalToConstant: 58).isActive = true
        view.widthAnchor.constraint(equalToConstant: 72).isActive = true
        return view
    }
}
